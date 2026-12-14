import { useState } from "react";
import { Calendar as CalendarIcon, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { localDateToYmd, ymdToLocalDate } from "@shared/dateGrid";
import { cn } from "@/lib/utils";

interface DatePickerProps {
  id?: string;
  value?: string;
  onChange: (nextYmd: string) => void;
  placeholder?: string;
  defaultMonth?: Date;
  disabled?: boolean;
  clearable?: boolean;
  align?: "start" | "center" | "end";
  className?: string;
  "aria-label"?: string;
}

/**
 * Standard shadcn/ui single-date picker composed from Popover + Button + Calendar.
 */
function DatePicker({
  id,
  value = "",
  onChange,
  placeholder = "选择日期",
  defaultMonth,
  disabled = false,
  clearable = true,
  align = "start",
  className,
  "aria-label": ariaLabel,
}: DatePickerProps) {
  const [open, setOpen] = useState(false);
  const selectedDate = ymdToLocalDate(value);
  const showClear = clearable && Boolean(value) && !disabled;

  return (
    <div data-slot="date-picker" className="relative flex w-full items-center">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            id={id}
            type="button"
            variant="outline"
            disabled={disabled}
            aria-label={ariaLabel}
            aria-expanded={open}
            className={cn(
              "h-9 w-full justify-start gap-2 px-3 font-normal tabular-nums",
              !value && "text-muted-foreground",
              showClear && "pr-8",
              className
            )}
          >
            <CalendarIcon className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate">{value || placeholder}</span>
          </Button>
        </PopoverTrigger>
        <PopoverContent align={align} className="w-auto p-0">
          <Calendar
            mode="single"
            selected={selectedDate}
            defaultMonth={selectedDate ?? defaultMonth}
            captionLayout="dropdown"
            reverseYears
            startMonth={new Date(2011, 0, 1)}
            endMonth={new Date(new Date().getFullYear() + 1, 11, 1)}
            onSelect={(day) => {
              onChange(day ? localDateToYmd(day) : "");
              if (day) setOpen(false);
            }}
          />
        </PopoverContent>
      </Popover>

      {showClear && (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="清除日期"
          onClick={() => onChange("")}
          className="absolute right-1.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
        >
          <X className="size-3" />
        </Button>
      )}
    </div>
  );
}

export { DatePicker };
