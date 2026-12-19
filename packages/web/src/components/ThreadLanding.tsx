import type { JSX } from "solid-js";
import { For } from "solid-js";
import { RelayAnimation } from "./RelayAnimation.tsx";

/**
 * The empty-state landing for a page with nothing in it yet. Built around the
 * same canvas signal orb as the hero, wrapped in two counter-rotating rings,
 * with a headline, a one-line invitation, and optional numbered steps. Used by
 * the overview's first-run state, an empty workspace pane, and a fresh thread.
 */

export interface LandingStep {
	title: string;
	copy: string;
}

export function ThreadLanding(props: {
	title: string;
	subtitle: JSX.Element;
	steps?: LandingStep[];
	/** Small meta row under the subtitle (version, model, …). */
	meta?: JSX.Element;
	/** Optional call to action, e.g. a New chat button. */
	action?: JSX.Element;
	/** Tighter art for a narrow pane. */
	compact?: boolean;
}) {
	return (
		<div class={props.compact ? "landing compact" : "landing"}>
			<div class="landing-art" aria-hidden="true">
				<span class="landing-ring" />
				<span class="landing-ring late" />
				<RelayAnimation />
			</div>
			<div class="landing-copy">
				<h2 class="landing-title">{props.title}</h2>
				<p class="landing-sub">{props.subtitle}</p>
				{props.meta}
				{props.steps && props.steps.length > 0 ? (
					<ol class="landing-steps">
						<For each={props.steps}>
							{(step, index) => (
								<li class="landing-step" style={{ "--step-index": String(index()) }}>
									<span class="landing-step-index">{index() + 1}</span>
									<span class="landing-step-body">
										<span class="landing-step-title">{step.title}</span>
										<span class="landing-step-copy">{step.copy}</span>
									</span>
								</li>
							)}
						</For>
					</ol>
				) : null}
				{props.action}
			</div>
		</div>
	);
}
