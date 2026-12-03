/**
 * Shows the active account next to the provider in Pi's built-in footer:
 *
 *     ↑12k ↓3k $0.42 (sub) 12%/200k        (anthropic, seat-a) claude-opus-4-5 • high
 *
 * Pi has no API for this, so we post-process FooterComponent.render(). The patch is
 * installed once per process (reload-safe) and degrades to the unmodified footer on
 * any unexpected layout.
 */
import { FooterComponent } from "@earendil-works/pi-coding-agent";
import { decorateLine } from "./footer-line.ts";

type LabelFor = (provider: string) => string | undefined;

const SLOT = Symbol.for("pi-accounts.footer");
interface Slot {
	labelFor?: LabelFor;
	original?: (width: number) => string[];
}

function slot(): Slot {
	const g = globalThis as any;
	g[SLOT] ??= {};
	return g[SLOT];
}

/** Returns false when the footer cannot be patched (caller should fall back to setStatus). */
export function installFooterLabel(labelFor: LabelFor): boolean {
	const proto = (FooterComponent as any)?.prototype;
	if (!proto || typeof proto.render !== "function") return false;
	const s = slot();
	s.labelFor = labelFor;
	if (!s.original) {
		const original = proto.render as (width: number) => string[];
		s.original = original;
		proto.render = function patchedRender(this: any, width: number): string[] {
			const lines = original.call(this, width);
			try {
				const model = this.session?.state?.model;
				const provider: string | undefined = model?.provider;
				const label = provider ? slot().labelFor?.(provider) : undefined;
				if (!label || !Array.isArray(lines) || typeof lines[1] !== "string") return lines;
				const copy = [...lines];
				copy[1] = decorateLine(copy[1]!, provider!, model?.id, label);
				return copy;
			} catch {
				return lines;
			}
		};
	}
	return true;
}

export function uninstallFooterLabel() {
	slot().labelFor = undefined;
}
