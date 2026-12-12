import { Box, Text, TextInput } from "../components.tsx";
import { theme } from "#/tui/theme.ts";
import type { CommandPaletteItem } from "../hooks/command-palette.ts";
import type { useCommandPalette } from "../hooks/command-palette.ts";

export interface CommandPaletteProps {
	palette: ReturnType<typeof useCommandPalette>;
	width?: number;
	placeholder?: string;
	/** True while the backing item list is still loading (e.g. file indexing). */
	loading?: boolean;
	/** Replaces the "No matches" line while `loading` is true. */
	loadingLabel?: string;
}

export function CommandPalette(props: CommandPaletteProps) {
	const {
		palette,
		width = 60,
		placeholder = "Type a command...",
		loading = false,
		loadingLabel = "Loading...",
	} = props;

	if (!palette.open.value) return <Box />;

	return (
		<Box position="absolute" top={0} left={0} right={0} bottom={0} justifyContent="center" alignItems="center">
			<Box
				width={width}
				flexDirection="column"
				padding={1}
				gap={1}
				bgColor={theme.surface}
				borderColor={theme.border}
				borderRadius
			>
				<TextInput
					value={palette.query.value}
					cursorPosition={palette.cursor.value}
					placeholder={placeholder}
					placeholderColor={theme.textDim}
					focused
					width={width - 4}
					maxLines={1}
				/>
				<Box flexDirection="column">
					{palette.matches.map((item: CommandPaletteItem, i: number) => {
						const isSelected = i === palette.selectedIndex.value;
						return (
							<Box
								key={item.id}
								flexDirection="row"
								justifyContent="space-between"
								gap={1}
								bgColor={isSelected ? theme.surfaceElevated : "default"}
							>
								<Text color={isSelected ? theme.text : theme.textMuted} bold={isSelected}>
									{item.title}
								</Text>
								{item.description && (
									<Text color={theme.textMuted} italic>
										{item.description}
									</Text>
								)}
							</Box>
						);
					})}
					{palette.matches.length === 0 &&
						(loading ? (
							<Text color={theme.textDim} italic>
								{loadingLabel}
							</Text>
						) : (
							<Text color={theme.textDim} italic>
								No matches
							</Text>
						))}
				</Box>
			</Box>
		</Box>
	);
}
