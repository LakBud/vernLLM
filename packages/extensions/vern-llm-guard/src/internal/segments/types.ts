import type { ImageSegment, Segment } from '../../types/index.js';

/** What the scan reads: text, and images for the detectors that take them. */
export type InputSegment = Segment | ImageSegment;

/** Where a segment lives, from the root that was extracted. */
export type Path = readonly (string | number)[];

/** What was cut out of a value. It holds only text unless images were asked for. */
export interface Extracted<S extends InputSegment = Segment> {
  segments: S[];
  /** One path per segment, in the same order. */
  paths: Path[];
  /**
   * Segments that are scanned but never rewritten, in the same order: a provider's reasoning
   * blocks are signed, so they must go back verbatim.
   */
  fixed: boolean[];
  /** Things no detector can read, such as images no check takes or values nested too deep. */
  unscanned: number;
  /** Segments that are the name of a property: the last step of the path is the name itself. */
  keys?: Set<number>;
  /** Objects of an answer that hold what cannot be read, such as private fields or bytes. */
  opaque?: number;
  /** Segments that can be read but not rewritten, such as an error's message. */
  readonly?: Set<number>;
  /** The entries of each `Map` and `Set` as they were read, since paths lead to them by number. */
  collections?: Map<Map<unknown, unknown> | Set<unknown>, readonly unknown[]>;
  /** The wrappers whose `thinking` goes back as it is, even where it shares an object with text. */
  verbatim?: Set<object>;
  /** The answer leads back into itself, so it can be read but not rewritten. */
  cyclic?: true;
}

/** A piece of one segment's text to replace. `end` is exclusive. */
export interface Replacement {
  segment: number;
  start: number;
  end: number;
  text: string;
}

/** One piece of a text to replace. `end` is exclusive. */
export interface SpanReplacement {
  start: number;
  end: number;
  text: string;
}
