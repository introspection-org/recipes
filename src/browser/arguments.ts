/**
 * The arguments each `browser` command takes, as the model sees them.
 * `scripts/generate-tool-schemas.mjs` turns each `Browser<Command>Arguments`
 * type into the JSON Schema in `arguments.generated.ts`: a field's doc
 * comment is its description and its tags are its limits.
 */

/**
 * The tab to use, from tabs; default the active tab
 * @minLength 1
 */
type TabId = string;

/**
 * A pixel coordinate in the latest screenshot
 * @asType integer
 * @minimum 0
 */
type Pixel = number;

export interface BrowserObserveArguments {
  tab_id?: TabId;
  /**
   * next_cursor from a previous observe, for the next page of the table
   * @asType integer
   * @minimum 0
   */
  cursor?: number;
}

export interface BrowserActArguments {
  tab_id?: TabId;
  /**
   * An el_… handle from the latest observe; omit it only to click at x and y
   * @minLength 1
   */
  element?: string;
  /** What to do to the element */
  action: "click" | "type" | "select";
  /** The value to type, or the option to select */
  text?: string;
  /** With y, where to click when the element table does not list the target */
  x?: Pixel;
  /** With x, where to click when the element table does not list the target */
  y?: Pixel;
}

export interface BrowserPressArguments {
  tab_id?: TabId;
  /**
   * Keys or chords to press in order, such as Enter or Shift+Tab
   * @minItems 1
   * @maxItems 32
   */
  keys: KeyChord[];
}

/**
 * One key or chord, such as Enter or Control+a
 * @minLength 1
 */
type KeyChord = string;

export interface BrowserScrollArguments {
  tab_id?: TabId;
  /** Which way to scroll */
  direction: "up" | "down";
}

export interface BrowserNavigateArguments {
  /**
   * The tab to load it in, or "new" for a new tab; default the active tab
   * @minLength 1
   */
  tab_id?: string;
  /**
   * The absolute URL to load
   * @minLength 1
   */
  url: string;
}

export type BrowserTabsArguments = Record<never, never>;

export interface BrowserScreenshotArguments {
  tab_id?: TabId;
}

export interface BrowserRunArguments {
  /**
   * What the driver should accomplish on the current page
   * @minLength 1
   */
  goal: string;
  /** Known field values by name, typed exactly rather than guessed */
  inputs?: Record<string, string>;
  /**
   * At most this many driver steps
   * @asType integer
   * @minimum 1
   * @maximum 60
   */
  max_steps?: number;
}
