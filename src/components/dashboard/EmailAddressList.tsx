"use client";

import { Input } from "@/components/ui/Input";
import {
  addEmailRow,
  canAddEmailRow,
  removeEmailRow
} from "@/lib/notifications/email-list";

type Props = {
  idPrefix: string;
  label: string;
  rows: string[];
  onChange: (rows: string[]) => void;
  placeholder?: string;
  disabled?: boolean;
  addLabel: string;
  removeLabel: string;
  invalidLabel: string;
  showInvalid?: boolean;
};

/**
 * One notification recipient field that can grow.
 * The first row is the original address. Each extra row can be removed.
 * The add control disappears once the field is full. Nothing on this
 * control tells the owner there is a cap.
 */
export function EmailAddressList({
  idPrefix,
  label,
  rows,
  onChange,
  placeholder,
  disabled,
  addLabel,
  removeLabel,
  invalidLabel,
  showInvalid
}: Props) {
  return (
    <div className="flex flex-col gap-2">
      <span className="text-sm font-medium text-parchment/80">{label}</span>
      {rows.map((value, index) => (
        <div key={`${idPrefix}-${index}`} className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <Input
              id={`${idPrefix}-${index}`}
              type="email"
              value={value}
              aria-label={index === 0 ? label : `${label}, additional`}
              placeholder={index === 0 ? placeholder : undefined}
              onChange={(e) => {
                const next = rows.slice();
                next[index] = e.target.value;
                onChange(next);
              }}
              disabled={disabled}
              autoComplete="off"
            />
          </div>
          {index > 0 && (
            <button
              type="button"
              className="mt-2 shrink-0 text-xs text-parchment/60 hover:text-parchment disabled:opacity-50"
              aria-label={removeLabel}
              data-testid={`${idPrefix}-remove-${index}`}
              onClick={() => onChange(removeEmailRow(rows, index))}
              disabled={disabled}
            >
              {removeLabel}
            </button>
          )}
        </div>
      ))}
      {canAddEmailRow(rows) && (
        <button
          type="button"
          className="self-start text-xs text-signal-teal hover:underline disabled:opacity-50"
          data-testid={`${idPrefix}-add`}
          onClick={() => onChange(addEmailRow(rows))}
          disabled={disabled}
        >
          {addLabel}
        </button>
      )}
      {showInvalid && (
        <p className="text-xs text-spark-orange" role="alert">
          {invalidLabel}
        </p>
      )}
    </div>
  );
}
