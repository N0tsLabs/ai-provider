import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Icon } from '../icons';

export interface ComboOption {
  value: string;
  label: string;
  hint?: string;
  keywords?: string;
}

/**
 * Searchable combobox that keeps a single stable <input> mounted while typing.
 * The previous datalist-based field rerendered the whole modal on debounce,
 * dropping focus mid-typing. Here filtering is purely derived React state;
 * async lookups run in the parent without replacing this input node.
 */
export function Combobox({ id, value, onChange, onSelect, options, placeholder, readOnly, disabled, loading }: {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  onSelect?: (option: ComboOption) => void;
  options: ComboOption[];
  placeholder?: string;
  readOnly?: boolean;
  disabled?: boolean;
  loading?: boolean;
}) {
  const listId = useId();
  const wrapRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const suppressFocusOpen = useRef(false);
  const lastOutsidePointerAt = useRef(0);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [active, setActive] = useState(0);
  // Remember the text the user typed, even after an option is chosen: the
  // controlled `value` becomes the selected option ID, while reopening the
  // menu should keep showing the same search result set.
  const [lastSearch, setLastSearch] = useState('');
  const filtered = useMemo(() => {
    const query = editing ? value : lastSearch;
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter((o) => `${o.value} ${o.label} ${o.hint ?? ''} ${o.keywords ?? ''}`.toLowerCase().includes(q));
  }, [editing, lastSearch, options, value]);
  useEffect(() => { setActive((i) => Math.min(i, Math.max(0, filtered.length - 1))); }, [filtered.length]);
  useEffect(() => {
    // External reset (for example switching provider mode) clears the old
    // search. Choosing an option keeps the remembered search intact.
    if (!value) setLastSearch('');
  }, [value]);
  useEffect(() => {
    function closeOutside(event: Event) {
      if (wrapRef.current?.contains(event.target as Node)) {
        lastOutsidePointerAt.current = 0;
        return;
      }
      lastOutsidePointerAt.current = Date.now();
      setOpen(false);
      setEditing(false);
    }
    // Capture phase ensures nested handlers that stop propagation cannot trap
    // the menu open. Listen to both pointer and mouse for older browsers.
    document.addEventListener('pointerdown', closeOutside, true);
    document.addEventListener('mousedown', closeOutside, true);
    return () => {
      document.removeEventListener('pointerdown', closeOutside, true);
      document.removeEventListener('mousedown', closeOutside, true);
    };
  }, []);
  function choose(option: ComboOption) {
    onChange(option.value);
    onSelect?.(option);
    setEditing(false);
    setOpen(false);
    // Keep keyboard/mouse selection flow consistent without firing onFocus and
    // immediately reopening a menu we just closed.
    if (document.activeElement !== inputRef.current) {
      suppressFocusOpen.current = true;
      inputRef.current?.focus();
    }
  }
  function toggleMenu() {
    if (readOnly || disabled) return;
    if (open) { setOpen(false); setEditing(false); return; }
    setEditing(false);
    setOpen(true);
    if (document.activeElement !== inputRef.current) {
      suppressFocusOpen.current = true;
      inputRef.current?.focus();
    }
  }
  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (readOnly || disabled) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!open) { setOpen(true); setEditing(false); setActive(0); } else setActive((i) => Math.min(filtered.length - 1, i + 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActive((i) => Math.max(0, i - 1));
    } else if (event.key === 'Enter') {
      if (open && filtered[active]) { event.preventDefault(); choose(filtered[active]!); }
    } else if (event.key === 'Escape') {
      if (open) { event.preventDefault(); setOpen(false); }
    } else if (event.key === 'Tab') {
      setOpen(false);
    }
  }
  return (
    <div className={`combobox${open && !readOnly ? ' open' : ''}`} ref={wrapRef}>
      <div className="combobox-input-wrap">
        <Icon name="search" size={15} className="combobox-search-icon" />
        <input
          ref={inputRef}
          id={id}
          className="input combobox-input"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={open && !readOnly}
          aria-controls={listId}
          aria-activedescendant={open && filtered[active] ? `${listId}-${active}` : undefined}
          autoComplete="off"
          spellCheck={false}
          value={value}
          readOnly={readOnly}
          disabled={disabled}
          placeholder={placeholder}
          onFocus={() => {
            if (readOnly || disabled) return;
            if (suppressFocusOpen.current) { suppressFocusOpen.current = false; return; }
            // A click on a surrounding <label> can programmatically focus the
            // input right after pointerdown outside. It should dismiss the
            // menu, not reopen it.
            if (Date.now() - lastOutsidePointerAt.current < 200) return;
            setEditing(false); setOpen(true);
          }}
          onClick={() => { if (!readOnly && !disabled && Date.now() - lastOutsidePointerAt.current >= 200) { setEditing(false); setOpen(true); } }}
          onBlur={(event) => {
            if (!event.currentTarget.parentElement?.parentElement?.contains(event.relatedTarget as Node | null)) {
              setOpen(false);
              setEditing(false);
            }
          }}
          onChange={(event) => {
            const next = event.target.value;
            onChange(next);
            setLastSearch(next);
            setEditing(true);
            setOpen(true);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
        />
        {loading
          ? <span className="combobox-spinner" aria-label="加载中" />
          : <span
              className={`combobox-chevron-btn${open ? ' open' : ''}`}
              aria-hidden="true"
              onMouseDown={(event) => { event.preventDefault(); event.stopPropagation(); toggleMenu(); }}
            ><Icon name="chevron" size={15} /></span>}
      </div>
      {open && !readOnly && !disabled && (
        <div className="combobox-menu" role="listbox" id={listId}>
          {filtered.length === 0 && <div className="combobox-empty">没有匹配项。可以直接输入自定义 ID。</div>}
          {filtered.map((option, index) => (
            <div
              key={option.value}
              id={`${listId}-${index}`}
              role="option"
              aria-selected={option.value === value}
              className={`combobox-option${index === active ? ' active' : ''}${option.value === value ? ' selected' : ''}`}
              onMouseEnter={() => setActive(index)}
              onMouseDown={(event) => { event.preventDefault(); choose(option); }}
            >
              <span className="combobox-option-main"><strong>{option.label}</strong>{option.value !== option.label && <span className="combobox-option-id">{option.value}</span>}</span>
              {option.hint && <span className="combobox-option-hint">{option.hint}</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
