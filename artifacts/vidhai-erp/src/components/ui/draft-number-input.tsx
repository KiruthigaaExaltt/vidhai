import * as React from "react";
import { Input } from "@/components/ui/input";

type DraftNumberInputProps = Omit<
  React.ComponentProps<typeof Input>,
  "value" | "onChange" | "type" | "defaultValue"
> & {
  /** The number held in form state. */
  value: number;
  /** Called with the parsed number on every keystroke. */
  onValueChange: (value: number) => void;
  /** How the value is shown while the field is not being edited. */
  format?: (value: number) => string;
};

/**
 * A number input whose shown text is the user's own typing while focused, and
 * the formatted state value otherwise. Use it where the stored value is
 * derived (a rate worked out from a typed amount, or an amount worked out from
 * a rate), so re-deriving it on every keystroke never rewrites what the user
 * is typing.
 */
export const DraftNumberInput = React.forwardRef<HTMLInputElement, DraftNumberInputProps>(
  ({ value, onValueChange, format, onFocus, onBlur, ...props }, ref) => {
    const shown = (number: number) =>
      Number.isFinite(number) && number !== 0
        ? format
          ? format(number)
          : String(number)
        : "";
    const [draft, setDraft] = React.useState<string | null>(null);
    return (
      <Input
        {...props}
        ref={ref}
        type="number"
        inputMode="decimal"
        value={draft ?? shown(value)}
        onFocus={(event) => {
          setDraft(shown(value));
          onFocus?.(event);
        }}
        onBlur={(event) => {
          setDraft(null);
          onBlur?.(event);
        }}
        onChange={(event) => {
          setDraft(event.target.value);
          const parsed = parseFloat(event.target.value);
          onValueChange(Number.isFinite(parsed) ? parsed : 0);
        }}
      />
    );
  },
);
DraftNumberInput.displayName = "DraftNumberInput";
