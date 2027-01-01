export interface VirtualWindow {
  startIndex: number;
  endIndex: number;
  paddingStart: number;
  paddingEnd: number;
  totalSize: number;
}

function sanitizeVirtualSize(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function sanitizeItemCount(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * Fenwick-tree backed prefix-sum index for O(log N) virtual list offset lookups,
 * point updates, and window resolution without O(N) per-frame allocations.
 */
export class VirtualSizeIndex {
  private count = 0;
  private sizes = new Float64Array(0);
  private tree = new Float64Array(1);
  private totalSize = 0;
  private maxBit = 0;

  constructor(
    itemCount: number,
    initialSizes?: ArrayLike<number> | ((index: number) => number),
  ) {
    if (typeof initialSizes === 'function') {
      this.reset(itemCount, initialSizes);
    } else if (initialSizes) {
      this.resetFromArrayLike(itemCount, initialSizes);
    } else {
      this.resetZero(itemCount);
    }
  }

  get length(): number {
    return this.count;
  }

  private allocate(nextCount: number): void {
    if (nextCount !== this.count) {
      this.count = nextCount;
      this.sizes = new Float64Array(nextCount);
      this.tree = new Float64Array(nextCount + 1);
      let bit = 1;
      while (bit << 1 <= nextCount && (bit << 1) > 0) {
        bit <<= 1;
      }
      this.maxBit = nextCount > 0 ? bit : 0;
    } else if (nextCount > 0) {
      this.tree[0] = 0;
    }
  }

  private resetZero(itemCount: number): void {
    const nextCount = sanitizeItemCount(itemCount);
    this.allocate(nextCount);
    this.sizes.fill(0);
    this.tree.fill(0);
    this.totalSize = 0;
  }

  private resetFromArrayLike(itemCount: number, values: ArrayLike<number>): void {
    const nextCount = sanitizeItemCount(itemCount);
    this.allocate(nextCount);
    const { sizes, tree } = this;
    let total = 0;

    for (let index = 0; index < nextCount; index += 1) {
      const size = sanitizeVirtualSize(values[index] ?? 0);
      sizes[index] = size;
      tree[index + 1] = size;
      total += size;
    }

    for (let index = 1; index <= nextCount; index += 1) {
      const parent = index + (index & -index);
      if (parent <= nextCount) {
        tree[parent] += tree[index];
      }
    }

    this.totalSize = total;
  }

  reset(itemCount: number, getSize: (index: number) => number): void {
    const nextCount = sanitizeItemCount(itemCount);
    this.allocate(nextCount);
    const { sizes, tree } = this;
    let total = 0;

    for (let index = 0; index < nextCount; index += 1) {
      const size = sanitizeVirtualSize(getSize(index));
      sizes[index] = size;
      tree[index + 1] = size;
      total += size;
    }

    for (let index = 1; index <= nextCount; index += 1) {
      const parent = index + (index & -index);
      if (parent <= nextCount) {
        tree[parent] += tree[index];
      }
    }

    this.totalSize = total;
  }

  getSize(index: number): number {
    if (!Number.isInteger(index) || index < 0 || index >= this.count) {
      return 0;
    }
    return this.sizes[index];
  }

  setSize(index: number, size: number): boolean {
    if (!Number.isInteger(index) || index < 0 || index >= this.count) {
      return false;
    }

    const nextSize = sanitizeVirtualSize(size);
    const prevSize = this.sizes[index];
    if (nextSize === prevSize) {
      return false;
    }

    const delta = nextSize - prevSize;
    this.sizes[index] = nextSize;
    this.totalSize = Math.max(0, this.totalSize + delta);

    const { tree, count } = this;
    for (let cursor = index + 1; cursor <= count; cursor += cursor & -cursor) {
      tree[cursor] += delta;
    }

    return true;
  }

  getOffset(index: number): number {
    if (this.count <= 0 || !Number.isFinite(index) || index <= 0) {
      return 0;
    }

    const clamped = Math.min(this.count, Math.floor(index));
    if (clamped >= this.count) {
      return this.totalSize;
    }

    const { tree } = this;
    let sum = 0;
    for (let cursor = clamped; cursor > 0; cursor -= cursor & -cursor) {
      sum += tree[cursor];
    }

    return Math.max(0, sum);
  }

  getTotalSize(): number {
    return this.totalSize;
  }

  /**
   * Returns the largest prefix length `pos` in `[0, count]` such that
   * `prefixSum(pos) < target`. Returns `0` when `target <= 0`.
   */
  private findLastPrefixBelow(target: number): number {
    if (this.count <= 0 || target <= 0) {
      return 0;
    }

    const { tree, count } = this;
    let pos = 0;
    let acc = 0;

    for (let bit = this.maxBit; bit > 0; bit >>= 1) {
      const next = pos + bit;
      if (next <= count && acc + tree[next] < target) {
        acc += tree[next];
        pos = next;
      }
    }

    return pos;
  }

  /**
   * Returns the 0-based index of the item covering `offset` (clamped to
   * `[0, itemCount - 1]`, or `0` when the index is empty).
   */
  findIndexAtOffset(offset: number): number {
    if (this.count <= 0) {
      return 0;
    }

    const safeOffset = Number.isFinite(offset) && offset > 0 ? offset : 0;
    const { tree, count } = this;
    let pos = 0;
    let acc = 0;

    for (let bit = this.maxBit; bit > 0; bit >>= 1) {
      const next = pos + bit;
      if (next <= count && acc + tree[next] <= safeOffset) {
        acc += tree[next];
        pos = next;
      }
    }

    return Math.min(count - 1, pos);
  }

  resolveWindow(options: {
    scrollOffset: number;
    viewportSize: number;
    overscan?: number;
  }): VirtualWindow {
    if (this.count <= 0) {
      return {
        startIndex: 0,
        endIndex: 0,
        paddingStart: 0,
        paddingEnd: 0,
        totalSize: 0,
      };
    }

    const overscan = Math.max(0, Math.floor(options.overscan ?? 0));
    const scrollOffset = Math.max(0, options.scrollOffset);
    const viewportSize = Math.max(0, options.viewportSize);
    const viewportStart = scrollOffset;
    const viewportEnd = scrollOffset + viewportSize;

    const rawStart = viewportStart <= 0 ? 0 : this.findLastPrefixBelow(viewportStart);
    const rawEnd =
      viewportEnd <= 0
        ? rawStart
        : Math.min(this.count, this.findLastPrefixBelow(viewportEnd) + 1);

    const startIndex = Math.max(0, rawStart - overscan);
    const endIndex = Math.min(this.count, Math.max(rawStart, rawEnd) + overscan);
    const paddingStart = this.getOffset(startIndex);
    const endOffset = this.getOffset(endIndex);

    return {
      startIndex,
      endIndex,
      paddingStart,
      paddingEnd: Math.max(0, this.totalSize - endOffset),
      totalSize: this.totalSize,
    };
  }
}

export function resolveVirtualWindow(options: {
  itemCount: number;
  getItemSize: (index: number) => number;
  scrollOffset: number;
  viewportSize: number;
  overscan?: number;
}): VirtualWindow {
  const itemCount = Math.max(0, Math.floor(options.itemCount));
  const overscan = Math.max(0, Math.floor(options.overscan ?? 0));
  const scrollOffset = Math.max(0, options.scrollOffset);
  const viewportSize = Math.max(0, options.viewportSize);

  if (itemCount <= 0) {
    return {
      startIndex: 0,
      endIndex: 0,
      paddingStart: 0,
      paddingEnd: 0,
      totalSize: 0,
    };
  }

  const sizes = new Array<number>(itemCount);
  let totalSize = 0;

  for (let index = 0; index < itemCount; index += 1) {
    const size = Math.max(0, options.getItemSize(index));
    sizes[index] = size;
    totalSize += size;
  }

  const viewportStart = scrollOffset;
  const viewportEnd = scrollOffset + viewportSize;

  let startIndex = 0;
  let offset = 0;

  while (startIndex < itemCount && offset + (sizes[startIndex] ?? 0) < viewportStart) {
    offset += sizes[startIndex] ?? 0;
    startIndex += 1;
  }

  let endIndex = startIndex;
  let endOffset = offset;

  while (endIndex < itemCount && endOffset < viewportEnd) {
    endOffset += sizes[endIndex] ?? 0;
    endIndex += 1;
  }

  startIndex = Math.max(0, startIndex - overscan);
  endIndex = Math.min(itemCount, endIndex + overscan);

  let paddingStart = 0;

  for (let index = 0; index < startIndex; index += 1) {
    paddingStart += sizes[index] ?? 0;
  }

  let renderedSize = 0;

  for (let index = startIndex; index < endIndex; index += 1) {
    renderedSize += sizes[index] ?? 0;
  }

  return {
    startIndex,
    endIndex,
    paddingStart,
    paddingEnd: Math.max(0, totalSize - paddingStart - renderedSize),
    totalSize,
  };
}

export function getVirtualOffset(
  index: number,
  getItemSize: (index: number) => number,
): number {
  const safeIndex = Math.max(0, Math.floor(index));
  let offset = 0;

  for (let current = 0; current < safeIndex; current += 1) {
    offset += Math.max(0, getItemSize(current));
  }

  return offset;
}

export function areVirtualWindowsEqual(left: VirtualWindow, right: VirtualWindow): boolean {
  return (
    left.startIndex === right.startIndex &&
    left.endIndex === right.endIndex &&
    left.paddingStart === right.paddingStart &&
    left.paddingEnd === right.paddingEnd &&
    left.totalSize === right.totalSize
  );
}
