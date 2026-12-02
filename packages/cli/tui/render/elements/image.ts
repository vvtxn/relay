import Y from "yoga-layout";
import { toAnsi } from "#/tui/core/primitives/color.ts";
import { borderPositions } from "#/tui/core/primitives/fill.ts";
import { theme } from "#/tui/theme.ts";
import type { ElementHandler, ImageInstance, Position } from "../types/index.ts";
import type { LayoutHandler } from "./index.ts";

/** Fixed cell box; the caller sizes it from the image's aspect ratio. */
export const ImageLayout: LayoutHandler<ImageInstance> = (instance) => {
	const { yogaNode, props } = instance;
	yogaNode.setFlexDirection(Y.FLEX_DIRECTION_COLUMN);
	yogaNode.setWidth(props.width ?? 36);
	yogaNode.setHeight(props.height ?? 9);
};

/**
 * Reserves a cell rectangle for an image. When the terminal speaks the kitty
 * graphics protocol and PNG data is present, it registers a placement that the
 * renderer draws after the text flush; otherwise it paints a framed caption so
 * the transcript still shows that an image exists.
 */
export const ImageElement: ElementHandler<ImageInstance> = (instance, context): Position[] => {
	const x = context.parentX + Math.round(instance.yogaNode.getComputedLeft());
	const y = context.parentY + Math.round(instance.yogaNode.getComputedTop());
	const w = Math.round(instance.yogaNode.getComputedWidth());
	const h = Math.round(instance.yogaNode.getComputedHeight());

	const data = instance.props.data;
	if (data && context.graphics === "kitty" && w > 0 && h > 0) {
		context.images.push({
			key: instance.props.imageId ?? instance.props.label ?? "image",
			data,
			x,
			y,
			cols: w,
			rows: h,
		});
		return [];
	}

	if (w <= 0 || h <= 0) return [];
	const label = (instance.props.label ?? "image").slice(0, Math.max(1, w - 4));
	return borderPositions(x, y, w, h, toAnsi(theme.border) ?? "", context.inheritedBg, false, {
		text: label,
		fgAnsi: toAnsi(theme.textDim) ?? null,
	});
};
