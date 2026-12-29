import type { CSSProperties } from 'react';

export interface SelectOption { value: string; label: string; disabled?: boolean }

/** Accessible styled native select. Unlike a text input it never needs to
 * unmount or rerender while the user is choosing; it is controlled by value. */
export function SelectField({ id, value, onChange, options, placeholder, disabled, className = '', style, ariaLabel }: {
  id?: string; value: string; onChange: (value: string) => void; options: SelectOption[]; placeholder?: string; disabled?: boolean; className?: string; style?: CSSProperties; ariaLabel?: string;
}) {
  return (
    <span className={`select-wrap ${className}`} style={style}>
      <select id={id} className="select" value={value} disabled={disabled} aria-label={ariaLabel} onChange={(event) => onChange(event.target.value)}>
        {placeholder !== undefined && <option value="">{placeholder}</option>}
        {options.map((option) => <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>)}
      </select>
      <span className="select-chevron" aria-hidden="true">⌄</span>
    </span>
  );
}
