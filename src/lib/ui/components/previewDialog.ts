import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Graphene from 'gi://Graphene';
import Pango from 'gi://Pango';
import St from 'gi://St';

import { gettext as _ } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Dialog from 'resource:///org/gnome/shell/ui/dialog.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';

import type CopyousExtension from '../../../extension.js';
import { ItemType } from '../../common/constants.js';
import { registerClass } from '../../common/gjs.js';
import { CustomColorScheme } from '../../common/settings.js';
import { ClipboardEntry, CodeMetadata, GroupMetadata } from '../../database/database.js';
import { EditDialog } from './editDialog.js';

const INITIAL_PREVIEW_LIMIT = 65536;
const HIGHLIGHT_LIMIT = 32768;
const MAX_PREVIEW_MATCHES = 500;

export function canPreview(entry: ClipboardEntry): boolean {
	return (
		entry.type === ItemType.Text ||
		entry.type === ItemType.Code ||
		entry.type === ItemType.Link ||
		entry.type === ItemType.File ||
		entry.type === ItemType.Files ||
		entry.type === ItemType.Character ||
		entry.type === ItemType.Group
	);
}

function formatEntryPreviewText(entry: ClipboardEntry): string {
	if (entry.type !== ItemType.Group) {
		return entry.content;
	}

	const items = (entry.metadata as Partial<GroupMetadata> | null)?.items ?? [];
	if (items.length === 0) return entry.content;

	return items
		.map((item, i) => {
			const header = `--- [${i + 1}/${items.length}] ${item.title || item.type} ---`;
			return `${header}\n${item.content}`;
		})
		.join('\n\n');
}

function countLines(text: string): number {
	if (text.length === 0) return 0;
	let lines = 1;
	for (let i = 0; i < text.length; i++) {
		if (text.charCodeAt(i) === 10) lines++;
	}
	return lines;
}

function findMatches(text: string, query: string): [number, number][] {
	if (query.length === 0) return [];
	const lowerText = text.toLowerCase();
	const lowerQuery = query.toLowerCase();
	const matches: [number, number][] = [];

	let from = 0;
	while (matches.length < MAX_PREVIEW_MATCHES) {
		const idx = lowerText.indexOf(lowerQuery, from);
		if (idx === -1) break;
		matches.push([idx, idx + lowerQuery.length]);
		from = idx + lowerQuery.length;
	}

	return matches;
}

function renderHighlightedMatches(
	text: string,
	matches: [number, number][],
	activeIndex: number,
	light: boolean,
): string {
	const bg = light ? '#F6D32D' : '#E5A50A';
	const activeBg = '#FF7800';
	const fg = '#000000';

	let out = '';
	let cursor = 0;
	for (let i = 0; i < matches.length; i++) {
		const [start, end] = matches[i]!;
		if (start > cursor) {
			out += GLib.markup_escape_text(text.slice(cursor, start), -1);
		}
		const color = i === activeIndex ? activeBg : bg;
		out += `<span bgcolor="${color}" fgcolor="${fg}" weight="bold">${GLib.markup_escape_text(text.slice(start, end), -1)}</span>`;
		cursor = end;
	}

	if (cursor < text.length) {
		out += GLib.markup_escape_text(text.slice(cursor), -1);
	}

	return out;
}

@registerClass()
export class PreviewDialog extends ModalDialog.ModalDialog {
	private readonly _scrollView: St.ScrollView;
	private readonly _label: St.Label;
	private readonly _searchEntry: St.Entry;
	private readonly _matchLabel: St.Label;
	private readonly _expandButton: St.Button | null = null;

	private readonly _fullText: string;
	private _expanded: boolean = false;
	private _matches: [number, number][] = [];
	private _activeMatch: number = -1;
	private _totalLines: number = 0;
	private _highlightSeq: number = 0;
	private _destroyed: boolean = false;

	constructor(
		private readonly ext: CopyousExtension,
		private readonly entry: ClipboardEntry,
		private readonly onDone?: () => void,
	) {
		super({
			styleClass: 'clipboard-item-preview-dialog',
			destroyOnClose: true,
			shellReactive: true,
		});

		const metadata = entry.type === ItemType.Code ? (entry.metadata as Partial<CodeMetadata> | null) : null;
		const langName = metadata?.language?.name ?? null;
		const titleBase = entry.title || entry.type;
		const title = langName ? `${titleBase} (${langName})` : titleBase;

		this._fullText = formatEntryPreviewText(entry);
		const totalChars = this._fullText.length;
		const totalLines = countLines(this._fullText);
		const content = new Dialog.MessageDialogContent({ title });
		this.contentLayout.add_child(content);

		// Meta line
		const metaLabel = new St.Label({
			style_class: 'clipboard-item-preview-meta',
			text: `${totalLines} lines · ${totalChars} chars`,
			x_align: Clutter.ActorAlign.CENTER,
		});
		content.add_child(metaLabel);

		// Internal search bar
		const searchBox = new St.BoxLayout({
			style_class: 'clipboard-item-preview-search',
			x_expand: true,
			y_align: Clutter.ActorAlign.CENTER,
		});
		content.add_child(searchBox);

		this._searchEntry = new St.Entry({
			hint_text: _('Search in preview…'),
			can_focus: true,
			x_expand: true,
		});
		searchBox.add_child(this._searchEntry);

		this._matchLabel = new St.Label({
			style_class: 'clipboard-item-preview-match-count',
			text: '',
			y_align: Clutter.ActorAlign.CENTER,
		});
		searchBox.add_child(this._matchLabel);

		// Scrollable preview body
		this._scrollView = new St.ScrollView({
			style_class: 'clipboard-item-preview-scrollview',
			hscrollbar_policy: St.PolicyType.NEVER,
			vscrollbar_policy: St.PolicyType.AUTOMATIC,
			x_expand: true,
			y_expand: true,
			overlay_scrollbars: true,
		});
		content.add_child(this._scrollView);

		const bodyBox = new St.BoxLayout({
			style_class: 'clipboard-item-preview-body',
			orientation: Clutter.Orientation.VERTICAL,
			x_expand: true,
			y_expand: true,
		});
		this._scrollView.child = bodyBox;

		this._label = new St.Label({
			style_class: 'clipboard-item-preview-text',
			x_expand: true,
			y_expand: true,
			reactive: true,
		});
		this._label.clutter_text.line_wrap = true;
		this._label.clutter_text.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
		this._label.clutter_text.selectable = true;
		if (entry.type === ItemType.Code) {
			this._label.add_style_class_name('monospace');
		}
		bodyBox.add_child(this._label);

		// Optional expand button for large content
		if (totalChars > INITIAL_PREVIEW_LIMIT) {
			const kb = Math.ceil(totalChars / 1024);
			this._expandButton = new St.Button({
				style_class: 'modal-dialog-button clipboard-item-preview-expand',
				label: `Show full content (${kb} KB)`,
				can_focus: true,
				x_align: Clutter.ActorAlign.CENTER,
			});
			this._expandButton.connect('clicked', () => {
				this._expanded = true;
				if (this._expandButton) this._expandButton.visible = false;
				this.renderContent();
			});
			content.add_child(this._expandButton);
		}

		// Search signals
		this._searchEntry.clutter_text.connect('text-changed', () => {
			this._activeMatch = 0;
			this.renderContent();
		});
		this._searchEntry.clutter_text.connect('key-press-event', (_actor, event: Clutter.Event) => {
			const key = event.get_key_symbol();
			if (key === Clutter.KEY_Return || key === Clutter.KEY_KP_Enter) {
				if (this._matches.length > 0) {
					const step = event.has_shift_modifier() ? -1 : 1;
					this._activeMatch = (this._activeMatch + step + this._matches.length) % this._matches.length;
					this.renderContent();
				}
				return Clutter.EVENT_STOP;
			}
			return Clutter.EVENT_PROPAGATE;
		});

		// Buttons
		this.addButton({
			label: _('Close'),
			action: () => this.close(),
			default: true,
			key: Clutter.KEY_Escape,
		});

		if (entry.type === ItemType.Text || entry.type === ItemType.Code) {
			this.addButton({
				label: _('Edit'),
				action: () => {
					this.close();
					const editDialog = new EditDialog(this.ext, this.entry);
					editDialog.open();
				},
			});
		}

		this.addButton({
			label: _('Copy'),
			action: () => {
				this.ext.clipboardManager?.copyEntry(this.entry).catch(() => {});
				this.close();
				this.onDone?.();
			},
		});

		this.addButton({
			label: _('Paste'),
			action: () => {
				this.ext.clipboardManager?.pasteEntry(this.entry).catch(() => {});
				this.close();
				this.onDone?.();
			},
		});

		this.setInitialKeyFocus(this._searchEntry);
		this.renderContent();
	}

	private getDisplayedText(): string {
		if (this._expanded || this._fullText.length <= INITIAL_PREVIEW_LIMIT) {
			return this._fullText;
		}
		return this._fullText.slice(0, INITIAL_PREVIEW_LIMIT);
	}

	private renderContent(): void {
		const seq = ++this._highlightSeq;
		const text = this.getDisplayedText();
		this._totalLines = Math.max(1, countLines(text));

		const query = this._searchEntry.text;
		const light = this.ext.themeManager?.colorScheme === CustomColorScheme.Light;

		if (query.length > 0) {
			this._matches = findMatches(text, query);
			if (this._matches.length === 0) {
				this._activeMatch = -1;
				this._matchLabel.text = '0 / 0';
				this._label.clutter_text.use_markup = false;
				this._label.text = text;
				return;
			}

			if (this._activeMatch < 0 || this._activeMatch >= this._matches.length) {
				this._activeMatch = 0;
			}
			const suffix = this._matches.length >= MAX_PREVIEW_MATCHES ? '+' : '';
			this._matchLabel.text = `${this._activeMatch + 1} / ${this._matches.length}${suffix}`;
			this._label.clutter_text.set_markup(
				renderHighlightedMatches(text, this._matches, this._activeMatch, light),
			);
			this.scrollToMatch(text, this._matches[this._activeMatch]![0]);
			return;
		}

		this._matches = [];
		this._activeMatch = -1;
		this._matchLabel.text = '';

		this._label.clutter_text.use_markup = false;
		this._label.text = text;

		if (this.entry.type === ItemType.Code && text.length <= HIGHLIGHT_LIMIT && this.ext.bunWorker?.isAvailable) {
			const meta = this.entry.metadata as Partial<CodeMetadata> | null;
			const languageId = meta?.language?.id ?? null;
			this.ext.bunWorker
				.highlight(text, languageId, light)
				.then(({ markup }) => {
					if (this._destroyed || seq !== this._highlightSeq) return;
					this._label.clutter_text.set_markup(markup);
				})
				.catch(() => {
					// Keep plain text on error
				});
		}
	}

	private scrollToMatch(text: string, matchOffset: number): void {
		let matchLine = 0;
		for (let i = 0; i < matchOffset; i++) {
			if (text.charCodeAt(i) === 10) matchLine++;
		}

		const adjustment = this._scrollView.vadjustment;
		const maxScroll = Math.max(0, adjustment.get_upper() - adjustment.page_size);
		if (maxScroll <= 0) return;

		const ratio = matchLine / this._totalLines;
		adjustment.value = Math.max(
			0,
			Math.min(maxScroll, ratio * adjustment.get_upper() - adjustment.page_size * 0.3),
		);
	}

	override vfunc_button_press_event(event: Clutter.Event): boolean {
		const [x, y] = event.get_coords();
		if (this.dialogLayout.get_transformed_extents().contains_point(new Graphene.Point({ x, y }))) {
			return Clutter.EVENT_PROPAGATE;
		}

		this.close();
		return Clutter.EVENT_STOP;
	}

	override vfunc_key_press_event(event: Clutter.Event): boolean {
		const key = event.get_key_symbol();
		if (event.has_control_modifier()) {
			if (key === Clutter.KEY_f || key === Clutter.KEY_F) {
				this._searchEntry.grab_key_focus();
				return Clutter.EVENT_STOP;
			}
			if (key === Clutter.KEY_p || key === Clutter.KEY_P) {
				this.close();
				return Clutter.EVENT_STOP;
			}
		}

		return super.vfunc_key_press_event(event);
	}

	override destroy(): void {
		this._destroyed = true;
		this._highlightSeq++;
		super.destroy();
	}
}
