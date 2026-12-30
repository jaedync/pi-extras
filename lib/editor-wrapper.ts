/**
 * Extensions that draw into the editor's border rows (the phase spinner, voice)
 * wrap whatever editor is installed, possibly another wrapper, and change only
 * what it renders. Everything else is forwarded, so wrappers chain in any order.
 */
import { CustomEditor, type ExtensionContext, type KeybindingsManager } from "@earendil-works/pi-coding-agent";
import type { AutocompleteProvider, EditorComponent, EditorTheme, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";

export type StatusIndicator = NonNullable<Parameters<CustomEditor["setWorkingStatusIndicator"]>[0]>;
type EditorFactory = ReturnType<ExtensionContext["ui"]["getEditorComponent"]>;
type EditorHost = { ui: Pick<ExtensionContext["ui"], "getEditorComponent" | "setEditorComponent"> };

export interface EditorDecoration {
	/** Redraws some of the base editor's rows; never called with an empty render. */
	render(lines: readonly string[], width: number, editor: WrappedEditor): readonly string[];
	/** Columns the text keeps free at each side, at least; for a glyph in front of it. */
	readonly minPaddingX?: number;
	/** Pi's working status changed; undefined clears it. */
	onWorkingStatus?(indicator: StatusIndicator | undefined): void;
	/** Observes Pi's actual cancel action, after overlays and autocomplete have consumed their own Escape. */
	onEscape?(): void;
	/** `render` threw; the base editor's lines were shown instead. */
	onRenderError?(error: unknown): void;
}

export class WrappedEditor extends CustomEditor {
	readonly base: EditorComponent;
	wantsKeyRelease?: boolean;
	private readonly decoration: EditorDecoration;

	constructor(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager, base: EditorComponent, decoration: EditorDecoration) {
		// Pi then leaves its working status to the editor, so a wrapper can draw it.
		super(tui, theme, keybindings, { embedWorkingStatus: true });
		this.base = base;
		this.decoration = decoration;
		this.wantsKeyRelease = base.wantsKeyRelease;
		if (base instanceof CustomEditor) this.actionHandlers = base.actionHandlers;
		if (decoration.minPaddingX) this.setPaddingX(0);
	}

	// Pi's Editor gives its caller a mutable array, but the base can be any component, whose lines Pi 1.6 makes readonly.
	render(width: number): string[] {
		this.syncBase();
		const lines = this.base.render(width);
		if (lines.length === 0) return [];
		// Pi does not catch an editor's render, and a throw there ends Pi; a row that cannot draw is left out.
		try {
			return [...this.decoration.render(lines, width, this)];
		} catch (error) {
			this.decoration.onRenderError?.(error);
			return [...lines];
		}
	}

	setWorkingStatusIndicator(indicator: StatusIndicator | undefined): void {
		super.setWorkingStatusIndicator(indicator);
		const forward = this.base as EditorComponent & { setWorkingStatusIndicator?: (indicator: StatusIndicator | undefined) => void };
		forward.setWorkingStatusIndicator?.(indicator);
		this.decoration.onWorkingStatus?.(indicator);
	}

	/** Pi sets callbacks and focus on the outermost editor; the base must see them too. */
	private syncBase(): void {
		this.base.onSubmit = this.onSubmit;
		this.base.onChange = this.onChange;
		if (this.base.borderColor !== undefined) this.base.borderColor = this.borderColor;
		const focusable = this.base as EditorComponent & { focused?: boolean };
		if ("focused" in focusable) focusable.focused = this.focused;
		if (!(this.base instanceof CustomEditor)) return;
		this.base.actionHandlers = this.actionHandlers;
		const onEscape = this.onEscape;
		this.base.onEscape = this.decoration.onEscape ? () => {
			try { this.decoration.onEscape?.(); } finally { onEscape?.call(this.base); }
		} : onEscape;
		this.base.onCtrlD = this.onCtrlD;
		this.base.onPasteImage = this.onPasteImage;
		this.base.onExtensionShortcut = this.onExtensionShortcut;
	}

	invalidate(): void {
		super.invalidate();
		this.base.invalidate();
	}

	handleInput(data: string): void {
		this.syncBase();
		this.base.handleInput(data);
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		this.syncBase();
		return this.base.handleMouse?.(event);
	}

	getText(): string {
		return this.base.getText();
	}

	getExpandedText(): string {
		return this.base.getExpandedText?.() ?? this.base.getText();
	}

	setText(text: string): void {
		this.syncBase();
		this.base.setText(text);
	}

	addToHistory(text: string): void {
		this.base.addToHistory?.(text);
	}

	insertTextAtCursor(text: string): void {
		this.base.insertTextAtCursor?.(text);
	}

	setAutocompleteProvider(provider: AutocompleteProvider): void {
		this.base.setAutocompleteProvider?.(provider);
	}

	setPaddingX(padding: number): void {
		const columns = Math.max(padding, this.decoration.minPaddingX ?? 0);
		super.setPaddingX(columns);
		this.base.setPaddingX?.(columns);
	}

	setAutocompleteMaxVisible(maxVisible: number): void {
		super.setAutocompleteMaxVisible(maxVisible);
		this.base.setAutocompleteMaxVisible?.(maxVisible);
	}
}

/** The factory under a wrapper factory in the chain, shared by copies of this module. */
const BASE_FACTORY = Symbol.for("pi-extras.editor-wrapper.base.v1");

type InstalledFactory = NonNullable<EditorFactory>;

function baseOf(factory: InstalledFactory): EditorFactory {
	return Reflect.get(factory as object, BASE_FACTORY) as EditorFactory;
}

/** True when `factory` wraps `wanted`, so installing again must update that layer, not add one. */
function wraps(factory: EditorFactory, wanted: InstalledFactory): boolean {
	for (let at = factory; at; at = baseOf(at)) if (at === wanted) return true;
	return false;
}

/** One wrapper in the chain; without `decorate` it passes the editor under it through. */
interface Layer {
	readonly factory: InstalledFactory;
	decorate: ((tui: TUI) => EditorDecoration) | undefined;
}

function layerOver(base: EditorFactory, decorate: (tui: TUI) => EditorDecoration): Layer {
	const layer: Layer = {
		factory: (tui, theme, keybindings) => {
			const editor = base?.(tui, theme, keybindings) ?? new CustomEditor(tui, theme, keybindings);
			return layer.decorate ? new WrappedEditor(tui, theme, keybindings, editor, layer.decorate(tui)) : editor;
		},
		decorate,
	};
	Reflect.set(layer.factory as object, BASE_FACTORY, base);
	return layer;
}

/** One extension's place in the editor chain: installed per session, removed on shutdown. */
export class EditorSlot {
	private layer: Layer | undefined;

	install(ctx: EditorHost, decorate: (tui: TUI) => EditorDecoration): void {
		const current = ctx.ui.getEditorComponent();
		if (current && this.layer && wraps(current, this.layer.factory)) {
			this.layer.decorate = decorate;
			// The editor on the screen was made with the old decoration.
			ctx.ui.setEditorComponent(current);
			return;
		}
		// Another program's wrapper can still hold the old layer, out of sight of `wraps`.
		if (this.layer) this.layer.decorate = undefined;
		this.layer = layerOver(current, decorate);
		ctx.ui.setEditorComponent(this.layer.factory);
	}

	/** Puts back the editor we wrapped, unless another extension has wrapped ours since. */
	restore(ctx: EditorHost): void {
		if (!this.layer || ctx.ui.getEditorComponent?.() !== this.layer.factory) return;
		ctx.ui.setEditorComponent(baseOf(this.layer.factory));
		this.layer = undefined;
	}
}
