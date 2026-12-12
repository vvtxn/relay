import { Box, Spinner, Text } from "#/tui/render/components.tsx";
import { theme } from "#/tui/theme.ts";

/** Shown while the initial session is being resolved. */
export function BootScreen() {
	return (
		<Box flex flexDirection="column" justifyContent="center" alignItems="center" gap={1} bgColor={theme.background}>
			<Box flexDirection="row" gap={1}>
				<Spinner color={theme.accent} />
				<Text color={theme.textDim}>Starting Relay...</Text>
			</Box>
		</Box>
	);
}

/** Shown when startup fails so errors never crash before render. */
export function BootError({ message }: { message: string }) {
	return (
		<Box flex flexDirection="column" justifyContent="center" alignItems="center" gap={1} bgColor={theme.background}>
			<Text color={theme.error} bold>
				Startup failed
			</Text>
			<Text color={theme.textMuted}>{message}</Text>
			<Text color={theme.textDim} italic>
				Check the server log under ~/.relay/logs, then restart with Ctrl+C.
			</Text>
		</Box>
	);
}
