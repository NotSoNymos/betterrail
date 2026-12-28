import { useT } from "@thinkrail/locales/react";
import { cn } from "@thinkrail/ui/utils";

export function AttentionDot({
	className,
	input = false,
}: {
	className?: string;
	input?: boolean;
}) {
	const t = useT();
	return (
		<span
			data-testid="attention-dot"
			role="img"
			data-input={input || undefined}
			title={input ? t("r94.input") : undefined}
			aria-label={t("components.attentionDot.label")}
			aria-description={input ? t("r94.input") : undefined}
			className={cn("flex size-20 shrink-0 items-center justify-center", className)}
		>
			<span
				aria-hidden
				className={cn("size-6 rounded-full", input ? "bg-feedback-info" : "bg-primary")}
			/>
		</span>
	);
}
