/* eslint-disable @typescript-eslint/unbound-method -- Canvas font accessors are native property descriptors and must be invoked with the rendering context as `this`; they are not class methods. */
interface CanvasFontTarget {
	font: string;
}

type FontSetter = NonNullable<PropertyDescriptor["set"]>;
type MarkedFontSetter = FontSetter & {
	__opencodeCanvasFontTrimOriginal?: PropertyDescriptor;
	__opencodeCanvasFontTrimRefs?: number;
};

function defaultCanvasFontTarget(): CanvasFontTarget | undefined {
	return typeof CanvasRenderingContext2D === "undefined"
		? undefined
		: CanvasRenderingContext2D.prototype;
}

function restoreWhenUnused(target: CanvasFontTarget, setter: MarkedFontSetter): () => void {
	let restored = false;
	return () => {
		if (restored) return;
		restored = true;
		const refs = (setter.__opencodeCanvasFontTrimRefs ?? 1) - 1;
		setter.__opencodeCanvasFontTrimRefs = refs;
		if (refs > 0) return;

		const original = setter.__opencodeCanvasFontTrimOriginal;
		if (!original) return;
		const current = Object.getOwnPropertyDescriptor(target, "font");
		if (current?.set !== setter) return;
		try {
			if (current.get === original.get) {
				Object.defineProperty(target, "font", original);
			} else {
				Object.defineProperty(target, "font", { ...current, set: original.set });
			}
		} catch {
			// The accessor changed while the guard was active; leave it alone.
		}
	};
}

/**
 * xterm's canvas and WebGL renderers build non-italic font strings with a
 * leading space (" normal 14px ..."). Chromium builds with the stricter font
 * parser reject that shorthand and keep the previous 10px sans-serif font.
 * xterm core already trims its own font string; this guard applies the same
 * normalization to the renderer addons and any other canvas consumer.
 *
 * The guard is reference-counted on the setter so overlapping plugin loads do
 * not disable it for each other. Returns a restore function that only restores
 * the accessor when the last installation is released and the accessor was not
 * replaced in the meantime.
 */
export function installCanvasFontTrim(
	target: CanvasFontTarget | undefined = defaultCanvasFontTarget(),
): () => void {
	if (!target) return () => undefined;

	const descriptor = Object.getOwnPropertyDescriptor(target, "font");
	if (!descriptor?.set || descriptor.configurable === false) return () => undefined;

	const existing = descriptor.set as MarkedFontSetter;
	if (existing.__opencodeCanvasFontTrimOriginal) {
		existing.__opencodeCanvasFontTrimRefs = (existing.__opencodeCanvasFontTrimRefs ?? 1) + 1;
		return restoreWhenUnused(target, existing);
	}

	const setter: MarkedFontSetter = function (this: CanvasFontTarget, value: string): void {
		Reflect.apply(descriptor.set!, this, [String(value).trim()]);
	};
	setter.__opencodeCanvasFontTrimOriginal = descriptor;
	setter.__opencodeCanvasFontTrimRefs = 1;

	try {
		Object.defineProperty(target, "font", {
			configurable: true,
			enumerable: descriptor.enumerable,
			get: descriptor.get,
			set: setter,
		});
	} catch {
		return () => undefined;
	}

	return restoreWhenUnused(target, setter);
}

/* eslint-enable @typescript-eslint/unbound-method -- Restore the rule after the native accessor helpers. */
