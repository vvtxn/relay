import type { Node as YogaNode } from "yoga-layout";
import type { KeyEvent } from "../../core/input.ts";
import type { GraphicsProtocol } from "../../core/terminal-graphics.ts";
import type { HookStore } from "../hooks/signals.ts";
import type { VNode } from "../jsx-runtime.ts";

/** Primitive children that render as text */
export type PrimitiveChild = string | number;

/** What gets stored in VNode after JSX compilation */
export type VNodeChild = { type: unknown; props: Record<string, unknown> };

/** Valid child types for components */
export type Child = VNodeChild | VNodeChild[] | PrimitiveChild | null | undefined | false;

/** Children prop type - what JSX accepts */
export type Children = Child | Child[];

/** Normalized child type stored in instances (after renderer processing) */
export type InstanceChild = Instance | PrimitiveChild;

export interface Cell {
	char: string;
	style: string;
	/** True for the trailing cell of a double-width character (skipped when flushing). */
	cont?: boolean;
}

export interface Position {
	x: number;
	y: number;
	text: string;
}

/** One image the terminal should draw after the cell flush. */
export interface ImagePlacement {
	/** Stable cache key; also determines the kitty image id. */
	key: string;
	/** Base64-encoded PNG data. */
	data: string;
	/** Absolute cell position (top-left). */
	x: number;
	y: number;
	cols: number;
	rows: number;
}

export interface RenderContext {
	parentX: number;
	parentY: number;
	/**
	 * ANSI background prefix of the nearest painted ancestor cell behind this
	 * element (null = terminal default). Elements that cut into their own
	 * surface — e.g. a border's ring and rounded corner cells — use it to show
	 * the backdrop instead of leaking their own fill.
	 */
	inheritedBg: string | null;
	/** Terminal graphics support for this process. */
	graphics: GraphicsProtocol;
	/** Shared sink for images painted outside the character grid. */
	images: ImagePlacement[];
	renderInstance: (instance: Instance, parentX: number, parentY: number, inheritedBg?: string | null) => Position[];
}

export type ElementHandler<T extends Instance = Instance> = (instance: T, context: RenderContext) => Position[];

export interface BaseProps {
	/** Child elements */
	children?: Children;
	/** Unique key for reconciliation */
	key?: string | number;
	/**
	 * Pointer click handler. Clicks are hit-tested against the element's painted
	 * rectangle; the deepest matching element wins, so row-level boxes receive
	 * clicks that land on their text.
	 */
	onClick?: (event: KeyEvent) => void;
}

export interface BoxProps extends BaseProps {
	/** Flex grow factor or boolean to enable flex */
	flex?: number | boolean;
	/** Direction of flex layout */
	flexDirection?: "row" | "column" | "row-reverse" | "column-reverse";
	/** Space between child elements */
	gap?: number;
	/** Inner padding on all edges */
	padding?: number;
	/** Horizontal inner padding (left and right); explicit sides take precedence */
	paddingX?: number;
	/** Vertical inner padding (top and bottom); explicit sides take precedence */
	paddingY?: number;
	/** Top inner padding */
	paddingTop?: number;
	/** Bottom inner padding */
	paddingBottom?: number;
	/** Left inner padding */
	paddingLeft?: number;
	/** Right inner padding */
	paddingRight?: number;
	/** Width of the element */
	width?: number;
	/** Height of the element */
	height?: number;
	/** Alignment along the main axis */
	justifyContent?: "flex-start" | "center" | "flex-end" | "space-between" | "space-around" | "space-evenly";
	/** Alignment along the cross axis */
	alignItems?: "flex-start" | "center" | "flex-end" | "stretch" | "baseline";
	/** Whether flex items wrap */
	flexWrap?: "wrap" | "wrap-reverse" | "nowrap";
	/** Background color of the box */
	bgColor?: string;
	/** Border color; when set, draws a 1-cell outline around the box, and the background fill is clipped inside it */
	borderColor?: string;
	/** Rounded corner glyphs for the border (only meaningful with `borderColor`) */
	borderRadius?: boolean;
	/** Label embedded in the top border after a leading dash: `╭─ Label ─────╮` (needs `borderColor`) */
	borderLabel?: string;
	/** Foreground of `borderLabel`; defaults to `borderColor` */
	borderLabelColor?: string;
	/** Position type for overlay behavior */
	position?: "relative" | "absolute";
	/** Top edge offset (for absolute positioning) */
	top?: number;
	/** left edge offset (for absolute positioning) */
	left?: number;
	/** Right edge offset (for absolute positioning) */
	right?: number;
	/** Bottom edge offset (for absolute positioning) */
	bottom?: number;
}

export interface TextProps extends BaseProps {
	/** Text color */
	color?: string;
	/** Background color */
	bgColor?: string;
	/** Whether text is bold */
	bold?: boolean;
	/** Whether text is italic */
	italic?: boolean;
	/** Whether text is underlined */
	underline?: boolean;
	/** Whether text has strikethrough */
	strikethrough?: boolean;
	/** Maximum width for text wrapping */
	width?: number;
	/** Maximum height for text (number of lines) */
	height?: number;
	/** Flex grow factor */
	flex?: number | boolean;
}

export interface TextInputProps extends BaseProps {
	/** Current value of the input */
	value?: string;
	/** Callback when value changes */
	onChange?: (value: string) => void;
	/** Placeholder text when empty */
	placeholder?: string;
	/** Width of the input field */
	width?: number;
	/** Fixed height in lines. If not set, height auto-scales based on content. */
	height?: number;
	/**
	 * Maximum auto-height in lines before the field scrolls internally to keep
	 * the cursor visible. Only used when `height` is not set; defaults to
	 * unlimited.
	 */
	maxLines?: number;
	/** Whether the input is focused */
	focused?: boolean;
	/** Cursor position within the input */
	cursorPosition?: number;
	/** Text color */
	color?: string;
	/** Placeholder text color */
	placeholderColor?: string;
}

export interface SpinnerProps extends BaseProps {
	/** Color of the spinner */
	color?: string;
	/** Frame interval in milliseconds (default: 80) */
	interval?: number;
	/** Current animation frame index (managed by Spinner component) */
	frame?: number;
}

export interface MarkdownProps extends BaseProps {
	/** Width constraint for text wrapping (inherits from parent Box if not set) */
	width?: number;
	/** Height constraint (inherits from parent Box if not set) */
	height?: number;
	/** Flex grow factor */
	flex?: number | boolean;
}

export interface ImageProps extends BaseProps {
	/** Base64-encoded PNG to draw through the terminal graphics protocol. */
	data?: string | null;
	/** Stable identity used for the terminal's transmitted-image cache. */
	imageId?: string;
	/** Size in terminal cells, usually derived from the image's aspect ratio. */
	width?: number;
	height?: number;
	/** Caption painted instead when graphics are unavailable or data is not PNG. */
	label?: string;
}

export interface ScrollAreaProps extends BoxProps {
	/** Current scroll offset (controlled by useScrollArea hook) */
	scrollOffset?: number;
	/** Whether the scroll area is focused for keyboard input */
	focused?: boolean;
	/** Show a scrollbar indicator */
	scrollbar?: boolean;
	/** Number of lines to scroll per step (default: 1) */
	scrollStep?: number;
	/** Callback when scroll metrics are computed during render */
	onMetrics?: (metrics: ScrollMetrics) => void;
	/** Callback to clamp scroll offset to valid range */
	onScrollOffsetChange?: (offset: number) => void;
}

export interface ScrollMetrics {
	viewportHeight: number;
	contentHeight: number;
	maxScroll: number;
}

/**
 * Element registry - single source of truth for all element types.
 * Extend via module augmentation to add custom elements.
 */
export interface ElementRegistry {
	box: { props: BoxProps; instance: BaseInstance<"box", BoxProps> };
	text: { props: TextProps; instance: BaseInstance<"text", TextProps> };
	textInput: { props: TextInputProps; instance: BaseInstance<"textInput", TextInputProps> };
	spinner: { props: SpinnerProps; instance: BaseInstance<"spinner", SpinnerProps> };
	scrollArea: { props: ScrollAreaProps; instance: BaseInstance<"scrollArea", ScrollAreaProps> };
	image: { props: ImageProps; instance: BaseInstance<"image", ImageProps> };
}

/** Base instance structure - all elements extend this */
export interface BaseInstance<T extends string = string, P extends BaseProps = BaseProps> {
	type: T;
	props: P;
	children: Instance[];
	yogaNode: YogaNode;
	/** The function component that produced this instance (for reconciliation identity) */
	componentType?: unknown;
	/** Hook state store for function components */
	hookStore?: HookStore;
	/**
	 * `memo()` identity for this instance's owner. Kept separate from
	 * `componentType` (which nested reconcilation may overwrite with an inner
	 * wrapper like `Box`) so the memo check stays stable. See `memo.ts`.
	 */
	memoComponent?: unknown;
	/** Props of the last memoized invocation (memo components only) */
	memoProps?: Record<string, unknown>;
	/** Direct output VNode of the last memoized invocation (memo components only) */
	memoOutput?: VNode | null;
}

/** All valid element type strings */
export type ElementTypeName = keyof ElementRegistry;

/** Union of all known instances - derived from registry */
export type Instance = ElementRegistry[keyof ElementRegistry]["instance"];

/** Type helper to extract instance by type name */
export type InstanceOfType<T extends ElementTypeName> = ElementRegistry[T]["instance"];

/** Props map for JSX type inference - derived from registry */
export type ElementPropsMap = { [K in ElementTypeName]: ElementRegistry[K]["props"] };

/** Convenience type aliases for specific instances */
export type BoxInstance = InstanceOfType<"box">;
export type TextInstance = InstanceOfType<"text">;
export type TextInputInstance = InstanceOfType<"textInput">;
export type SpinnerInstance = InstanceOfType<"spinner">;
export type ScrollAreaInstance = InstanceOfType<"scrollArea">;
export type ImageInstance = InstanceOfType<"image">;

/** Element type constants */
export const ElementType = {
	BOX: "box",
	TEXT: "text",
	TEXT_INPUT: "textInput",
	SPINNER: "spinner",
	SCROLL_AREA: "scrollArea",
	IMAGE: "image",
} as const satisfies Record<string, ElementTypeName>;
