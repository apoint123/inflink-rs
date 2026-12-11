// from https://github.com/martinstark/throttle-ts
export const throttle = <R, A extends unknown[]>(
	fn: (...args: A) => R,
	delay: number,
): [(...args: A) => R | undefined, () => void, () => void] => {
	let lastExecutedAt = Number.NEGATIVE_INFINITY;
	let cancelled = false;

	return [
		(...args: A) => {
			if (cancelled) return undefined;
			const now = performance.now();
			if (now - lastExecutedAt < delay) return undefined;
			lastExecutedAt = now;
			return fn(...args);
		},
		() => {
			cancelled = true;
		},
		() => {
			lastExecutedAt = Number.NEGATIVE_INFINITY;
		},
	];
};
