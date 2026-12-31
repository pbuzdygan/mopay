import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { Icon, Input } from '../ui';
import { isSubscriptionCurrency, subscriptionCurrencies } from './model';

type Props = {
  value: string;
  onChange: (value: string) => void;
};

export function CurrencyPicker({ value, onChange }: Props) {
  const listId = useId();
  const initialValue = useRef(value);
  const [query, setQuery] = useState<string | null>(null);
  const [active, setActive] = useState(-1);
  const open = query !== null;
  const matches = subscriptionCurrencies.filter(currency => currency.startsWith(query ?? ''));
  const optionId = (index: number) => `${listId}-${index}`;
  const activeId = open && active >= 0 ? optionId(active) : undefined;

  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' });
  }, [activeId]);

  function show() {
    if (open) return;
    initialValue.current = value;
    setQuery('');
  }

  function close() {
    setQuery(null);
    setActive(-1);
  }

  function choose(currency: string) {
    onChange(currency);
    close();
  }

  function handleKey(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      show();
      if (!matches.length) return;
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const next = active === -1 ? (step === 1 ? 0 : matches.length - 1)
        : (active + step + matches.length) % matches.length;
      setActive(next);
    } else if (open && event.key === 'Enter') {
      event.preventDefault();
      const match = matches[active] ?? (isSubscriptionCurrency(value) ? value : undefined);
      if (match) choose(match);
    } else if (open && event.key === 'Escape') {
      event.preventDefault();
      choose(initialValue.current);
    }
  }

  return (
    <div className="subscription-currency-picker">
      <Input label="Currency" role="combobox" aria-autocomplete="list" aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={activeId}
        autoComplete="off" autoCapitalize="characters" spellCheck={false} value={value}
        onFocus={(event) => { show(); event.currentTarget.select(); }}
        onClick={show} onBlur={close} onKeyDown={handleKey}
        onChange={(event) => {
          show();
          const code = event.target.value.trim().toUpperCase();
          onChange(code);
          setQuery(code);
          setActive(-1);
        }} />
      <Icon name="chevron-down" size="sm" className="subscription-currency-chevron" />
      {open && (
        <div className="subscription-currency-popup">
          <ul id={listId} role="listbox" aria-label="Currencies">
            {matches.map((currency, index) => (
              <li key={currency} id={optionId(index)} role="option" aria-selected={index === active}
                onMouseDown={(event) => event.preventDefault()} onClick={() => choose(currency)}>
                {currency}
              </li>
            ))}
          </ul>
          {!matches.length && <span role="status">No matching currency</span>}
        </div>
      )}
    </div>
  );
}
