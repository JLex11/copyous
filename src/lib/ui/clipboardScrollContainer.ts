import Clutter from 'gi://Clutter';
import St from 'gi://St';

import type CopyousExtension from '../../extension.js';
import { ItemType } from '../common/constants.js';
import { registerClass } from '../common/gjs.js';
import { ClipboardEntry, LinkMetadata } from '../database/database.js';
import {
	get_first_visible_child,
	get_last_visible_child,
	get_n_visible_children,
	get_next_visible_sibling,
	get_previous_visible_sibling,
} from '../misc/actor.js';
import { SearchSnippet, buildSearchSnippet } from '../misc/searchParser.js';
import { ClipboardItem } from './items/clipboardItem.js';
import { State, StatusItem } from './items/statusItem.js';
import { SearchChange, SearchQuery } from './searchEntry.js';

const INITIAL_RENDER_LIMIT = 24;
const RENDER_BATCH_SIZE = 20;

@registerClass()
export class ClipboardScrollContainer extends St.BoxLayout {
	private readonly ext: CopyousExtension;
	private readonly _statusItem: StatusItem;
	private _itemFactory: ((entry: ClipboardEntry) => ClipboardItem | null) | null = null;
	private _selectionIndexProvider: ((entryId: number) => number) | null = null;
	private _entries: ClipboardEntry[] = [];
	private _items: Map<number, ClipboardItem> = new Map();
	private _matchedIds: Set<number> | null = null;
	private _searchSnippets: Map<number, SearchSnippet> = new Map();
	private _renderLimit: number = INITIAL_RENDER_LIMIT;
	private _searchSeq: number = 0;
	private _hasMore: boolean = false;
	private _lastFocus: Clutter.Actor | null = null;
	private _lastQuery: SearchQuery | null = null;

	constructor(ext: CopyousExtension) {
		super({
			style_class: 'clipboard-item-list',
			x_align: Clutter.ActorAlign.START,
			x_expand: false,
		});

		this.ext = ext;
		this._statusItem = new StatusItem(ext);
		this.updateVisible();
	}

	public setItemFactory(factory: (entry: ClipboardEntry) => ClipboardItem | null): void {
		this._itemFactory = factory;
	}

	public setSelectionIndexProvider(provider: (entryId: number) => number): void {
		this._selectionIndexProvider = provider;
	}

	public syncSelectionBadges(): void {
		for (const [id, item] of this._items) {
			item.setSelectionIndex(this._selectionIndexProvider?.(id) ?? 0);
		}
	}

	private updateVisible() {
		const n = get_n_visible_children(this);
		if (n === 0) {
			if (this._statusItem.get_parent() === null) {
				this.add_child(this._statusItem);
			}
			this.x_align = Clutter.ActorAlign.CENTER;
			this.x_expand = true;

			if (this._entries.length === 0) {
				this._statusItem.state = State.Empty;
			} else {
				this._statusItem.state = State.NoResults;
			}
		} else if (n >= 2 && this._statusItem.get_parent() !== null) {
			this.remove_child(this._statusItem);
			this.x_align = Clutter.ActorAlign.START;
			this.x_expand = false;
		}

		this.updatePseudoclasses();
	}

	// Only change pseudo-classes that differ, since every change restyles and relayouts the item
	private updatePseudoclasses(): void {
		const first = get_first_visible_child(this);
		const last = get_last_visible_child(this);
		for (const child of this.get_children()) {
			if (!(child instanceof St.Widget)) continue;
			if (child.has_style_pseudo_class('first-child') !== (child === first)) {
				if (child === first) child.add_style_pseudo_class('first-child');
				else child.remove_style_pseudo_class('first-child');
			}
			if (child.has_style_pseudo_class('last-child') !== (child === last)) {
				if (child === last) child.add_style_pseudo_class('last-child');
				else child.remove_style_pseudo_class('last-child');
			}
		}
	}

	private nextFocus(child: Clutter.Actor, animate: boolean = true): void {
		if (child.get_parent() !== this) return;

		let newFocus = get_next_visible_sibling(child);
		if (!newFocus && this._hasMore) {
			this.loadMore();
			newFocus = get_next_visible_sibling(child);
		}
		newFocus ??= get_previous_visible_sibling(child);

		if (newFocus && newFocus !== this._statusItem) {
			this.focusChild(newFocus, animate);
		} else {
			// Navigate to the search entry
			global.focus_manager.get_group(this).grab_key_focus();
		}
	}

	public focusChild(child: Clutter.Actor, animate: boolean = true): void {
		if (child.get_parent() !== this) return;

		this._lastFocus = child;
		child.grab_key_focus();
		this.scrollToChild(child, animate);
	}

	public scrollToFocus(animate: boolean = true): void {
		for (const child of this.get_children()) {
			if (child.has_key_focus()) {
				this._lastFocus = child;
				this.scrollToChild(child, animate);
				return;
			}
		}
	}

	public scrollToChild(child: Clutter.Actor, animate: boolean = true): void {
		if (child.get_parent() !== this) return;

		const box = child.get_allocation_box();
		let adjustment: St.Adjustment;
		let value: number;
		if (this.orientation === Clutter.Orientation.HORIZONTAL) {
			adjustment = this.hadjustment;
			value = box.x1 + box.get_width() * 0.5 - adjustment.page_size * 0.5;
		} else {
			adjustment = this.vadjustment;
			value = box.y1 + box.get_height() * 0.5 - adjustment.page_size * 0.5;
		}

		if (this.text_direction === Clutter.TextDirection.RTL) {
			value = adjustment.get_upper() - adjustment.page_size - value;
		}

		if (animate) {
			adjustment.ease(value, { duration: 150, mode: Clutter.AnimationMode.EASE_OUT_QUAD });
		} else {
			adjustment.value = value;
		}
	}

	public addEntry(entry: ClipboardEntry): void {
		if (this._entries.includes(entry)) return;

		const insertIndex = this.insertEntrySorted(entry);

		// Move item when datetime changes
		entry.connectObject(
			'notify::datetime',
			() => {
				this.moveEntrySorted(entry);
				const item = this._items.get(entry.id);
				if (item) this.insertItemActorSorted(item);
				this.syncRenderedItems();
			},
			'delete',
			() => this.removeEntry(entry),
			'notify::content',
			() => this.onEntryChanged(entry),
			'notify::pinned',
			() => this.onEntryChanged(entry),
			'notify::tag',
			() => this.onEntryChanged(entry),
			'notify::type',
			() => this.onEntryChanged(entry),
			'notify::metadata',
			() => this.onEntryChanged(entry),
			'notify::title',
			() => this.onEntryChanged(entry),
			this,
		);

		if (this._lastQuery?.query && this.ext.bunWorker?.isAvailable) {
			this.search(this._lastQuery);
			return;
		}

		if (insertIndex < this._renderLimit || this._items.size < this._renderLimit) {
			this.syncRenderedItems();
		} else {
			this._hasMore = true;
		}
	}

	private insertEntrySorted(entry: ClipboardEntry): number {
		let i = 0;
		while (i < this._entries.length && this._entries[i]!.datetime.compare(entry.datetime) > 0) {
			i++;
		}
		this._entries.splice(i, 0, entry);
		return i;
	}

	private moveEntrySorted(entry: ClipboardEntry): void {
		const idx = this._entries.indexOf(entry);
		if (idx !== -1) this._entries.splice(idx, 1);
		this.insertEntrySorted(entry);
	}

	private insertItemActorSorted(item: ClipboardItem): void {
		if (item.get_parent() === this) this.remove_child(item);

		let i = 0;
		for (const c of this.get_children()) {
			if (c instanceof ClipboardItem && c.entry.datetime.compare(item.entry.datetime) <= 0) {
				this.insert_child_at_index(item, i);
				return;
			}
			i++;
		}

		this.add_child(item);
	}

	private entryMatchesLocal(entry: ClipboardEntry, query: SearchQuery): boolean {
		if (query.query.length === 0) {
			return query.matchesProperties(entry.pinned, entry.tag, entry.type);
		}

		if (entry.type === ItemType.Image) {
			return query.matchesEntry(false, entry);
		}

		if (entry.type === ItemType.Link && entry.metadata) {
			const meta = entry.metadata as Partial<LinkMetadata>;
			const texts = [entry.content];
			if (meta.title) texts.push(meta.title);
			if (meta.description) texts.push(meta.description);
			return query.matchesEntry(false, entry, ...texts);
		}

		return query.matchesEntry(false, entry, entry.content);
	}

	private getSnippetForEntry(entry: ClipboardEntry): SearchSnippet | null {
		if (!this._lastQuery?.parsed.hasTextCriteria) return null;
		if (entry.type !== ItemType.Text && entry.type !== ItemType.Code) return null;

		if (this._matchedIds !== null) {
			return this._searchSnippets.get(entry.id) ?? null;
		}

		if (this._searchSnippets.has(entry.id)) {
			return this._searchSnippets.get(entry.id) ?? null;
		}

		const snippet = buildSearchSnippet(entry.content, this._lastQuery.parsed);
		if (snippet) {
			this._searchSnippets.set(entry.id, snippet);
		}
		return snippet;
	}

	private entryMatches(entry: ClipboardEntry): boolean {
		if (this._matchedIds !== null) {
			return this._matchedIds.has(entry.id);
		}

		if (this._lastQuery !== null) {
			return this.entryMatchesLocal(entry, this._lastQuery);
		}

		return true;
	}

	private syncRenderedItems(): void {
		let shown = 0;
		let hasMore = false;

		for (const entry of this._entries) {
			const matches = this.entryMatches(entry);
			let item = this._items.get(entry.id);

			if (matches && shown < this._renderLimit) {
				if (!item) {
					const created = this._itemFactory?.(entry) ?? null;
					if (!created) continue;

					item = created;
					this._items.set(entry.id, item);
					this.insertItemActorSorted(item);
				}

				if (!item.visible) item.visible = true;
				item.setSearchSnippet(this.getSnippetForEntry(entry));
				item.setSelectionIndex(this._selectionIndexProvider?.(entry.id) ?? 0);
				shown++;
			} else {
				if (matches) hasMore = true;
				if (item && item.visible) item.visible = false;
			}
		}

		this._hasMore = hasMore;
		this.updateVisible();
	}

	public loadMore(count: number = RENDER_BATCH_SIZE): boolean {
		if (!this._hasMore) return false;

		this._renderLimit += count;
		this.syncRenderedItems();
		return true;
	}

	public clearItems(): void {
		let focus = false;
		for (const entry of this._entries) {
			entry.disconnectObject(this);
		}
		this._entries = [];
		this._matchedIds = null;
		this._searchSnippets.clear();
		this._renderLimit = INITIAL_RENDER_LIMIT;
		this._searchSeq++;
		this._hasMore = false;

		for (const child of this.get_children()) {
			if (child instanceof ClipboardItem) {
				focus ||= child.has_key_focus();
				this.remove_child(child);
				child.destroy();
			}
		}
		this._items.clear();

		this.updateVisible();

		if (focus) {
			// Navigate to the search entry
			global.focus_manager.get_group(this).navigate_focus(this, St.DirectionType.UP, true);
		}
	}

	private removeEntry(entry: ClipboardEntry): void {
		entry.disconnectObject(this);
		const idx = this._entries.indexOf(entry);
		if (idx !== -1) this._entries.splice(idx, 1);

		const item = this._items.get(entry.id);
		if (item) {
			this._items.delete(entry.id);
			this.removeItem(item);
			item.destroy();
		}

		this.syncRenderedItems();
	}

	public removeItem(child: ClipboardItem): void {
		if (child.get_parent() !== this) return;

		const hasKeyFocus = child.has_key_focus();
		let newFocus = null;
		if (hasKeyFocus) {
			newFocus = get_next_visible_sibling(child) ?? get_previous_visible_sibling(child);
		}

		this.remove_child(child);
		this.updateVisible();

		if (hasKeyFocus) {
			if (newFocus && newFocus !== this._statusItem) {
				this.focusChild(newFocus);
			} else {
				this._lastFocus = null;

				// Navigate to the search entry
				global.focus_manager.get_group(this).navigate_focus(this, St.DirectionType.UP, true);
			}
		}
	}

	public selectItem(index: number): boolean {
		if (index >= this._renderLimit && this._hasMore) {
			this.loadMore(index + 1 - this._renderLimit);
		}

		let i = 0;
		for (const child of this.get_children()) {
			if (child instanceof ClipboardItem && child.visible) {
				if (i === index) {
					this.focusChild(child);
					return true;
				}

				i++;
			}
		}

		return false;
	}

	public selectNextItem() {
		let focusChild: ClipboardItem | null = null;

		for (const child of this.get_children()) {
			if (focusChild === null && child instanceof ClipboardItem && child.visible) {
				focusChild = child;
			}

			if (child.has_key_focus()) {
				this.nextFocus(child);
				return;
			}
		}

		if (focusChild !== null) {
			this.focusChild(focusChild);
		}
	}

	public search(query: SearchQuery): void {
		this._lastQuery = query.withChange(SearchChange.Different);
		this._renderLimit = INITIAL_RENDER_LIMIT;
		const seq = ++this._searchSeq;

		if (query.query.length > 0 && this.ext.bunWorker?.isAvailable) {
			this.ext.bunWorker
				.searchEntries({
					query: query.query,
					pinned: query.pinned,
					excludePinned: query.excludePinned,
					tag: query.tag,
					excludeTagged: query.excludeTagged,
					type: query.type,
				})
				.then(({ ids, snippets }) => {
					if (seq !== this._searchSeq) return;
					this._matchedIds = new Set(ids);
					this._searchSnippets.clear();
					for (const [idStr, snippet] of Object.entries(snippets)) {
						this._searchSnippets.set(Number(idStr), snippet);
					}
					this.applySearchResult();
				})
				.catch(() => {
					if (seq !== this._searchSeq) return;
					this._matchedIds = null;
					this._searchSnippets.clear();
					this.applySearchResult();
				});
			return;
		}

		this._matchedIds = null;
		this._searchSnippets.clear();
		this.applySearchResult();
	}

	private applySearchResult(): void {
		let focusChild: ClipboardItem | null = null;
		let hadFocus = false;
		for (const child of this.get_children()) {
			if (child instanceof ClipboardItem && child.has_key_focus()) {
				hadFocus = true;
				focusChild = child;
				break;
			}
		}

		this.syncRenderedItems();

		const firstVisible = get_first_visible_child(this);
		if (focusChild && focusChild.visible) {
			this.focusChild(focusChild, false);
		} else if (this._lastFocus && this._lastFocus.visible) {
			this.scrollToChild(this._lastFocus, false);
		} else if (hadFocus && firstVisible instanceof ClipboardItem) {
			this.focusChild(firstVisible, false);
		}
	}

	private onEntryChanged(_entry: ClipboardEntry): void {
		if (!this._lastQuery) return;

		if (this._lastQuery.query.length > 0 && this.ext.bunWorker?.isAvailable) {
			this.search(this._lastQuery);
			return;
		}

		this.syncRenderedItems();
	}

	public activateFirst(): void {
		const first = get_first_visible_child(this);
		if (first instanceof St.Button) {
			first.vfunc_clicked(1);
		}
	}

	override vfunc_navigate_focus(from: Clutter.Actor | null, direction: St.DirectionType): boolean {
		// Navigation from the search entry
		if (from?.get_parent() !== this) {
			// If tab navigation is used, then focus on first or last child
			if (direction === St.DirectionType.TAB_FORWARD || direction === St.DirectionType.TAB_BACKWARD) {
				this._lastFocus = null;
				const child =
					direction === St.DirectionType.TAB_BACKWARD
						? get_last_visible_child(this)
						: get_first_visible_child(this);
				if (child !== this._statusItem) {
					this._lastFocus = child;
				}
			}

			// If the last focus is null or not visible, then focus the first visible child
			if (this._lastFocus === null || !this._lastFocus.visible || this._lastFocus.get_parent() !== this) {
				this._lastFocus = null;
				const child = get_first_visible_child(this);
				if (child !== this._statusItem) {
					this._lastFocus = child;
				}
			}

			// Navigate to the search entry
			if (!this._lastFocus) return Clutter.EVENT_PROPAGATE;

			this._lastFocus.grab_key_focus();
			this.scrollToChild(this._lastFocus);
			return Clutter.EVENT_STOP;
		}

		const first = get_first_visible_child(this);
		let last = get_last_visible_child(this);
		const movingForward =
			direction === St.DirectionType.TAB_FORWARD ||
			direction === St.DirectionType.RIGHT ||
			direction === St.DirectionType.DOWN;
		if (movingForward && from === last && this._hasMore) {
			this.loadMore();
			last = get_last_visible_child(this);
		}

		if (this.orientation === Clutter.Orientation.HORIZONTAL) {
			// If up or shift tab navigation then focus the search entry
			if (direction === St.DirectionType.UP) {
				this._lastFocus = from;

				// Navigate to the search entry
				return Clutter.EVENT_PROPAGATE;
			}

			// Ignore down navigation
			if (direction === St.DirectionType.DOWN) {
				return Clutter.EVENT_STOP;
			}
		} else {
			// If on the first child then focus the search entry
			if (from === first && direction === St.DirectionType.UP) {
				this._lastFocus = from;

				// Navigate to the search entry
				return Clutter.EVENT_PROPAGATE;
			}

			// If on the last child then focus on footer
			if (from === last && direction === St.DirectionType.DOWN) {
				this._lastFocus = from;
				return Clutter.EVENT_STOP;
			}

			// Ignore left and right navigation
			if (direction === St.DirectionType.LEFT || direction === St.DirectionType.RIGHT) {
				return Clutter.EVENT_STOP;
			}
		}

		// If on first child and shift tab navigation then focus the search entry
		if (from === first && direction === St.DirectionType.TAB_BACKWARD) {
			this._lastFocus = from;

			// Navigate to the search entry
			return Clutter.EVENT_PROPAGATE;
		}

		// If on last child and tab navigation then focus the footer
		if (from === last && direction === St.DirectionType.TAB_FORWARD) {
			this._lastFocus = from;

			// Navigate to footer
			return Clutter.EVENT_PROPAGATE;
		}

		// Otherwise map navigation to tab navigation due to weird behavior for a larger number of items
		const tabDirection = movingForward ? St.DirectionType.TAB_FORWARD : St.DirectionType.TAB_BACKWARD;
		const res = super.vfunc_navigate_focus(from, tabDirection);
		this.scrollToFocus();
		return res;
	}

	override vfunc_map(): void {
		this._lastFocus = null;
		this.hadjustment.value = 0;
		this.vadjustment.value = 0;

		super.vfunc_map();
	}

	override destroy(): void {
		for (const entry of this._entries) {
			entry.disconnectObject(this);
		}
		this._entries = [];
		this._items.clear();

		super.destroy();
	}
}
