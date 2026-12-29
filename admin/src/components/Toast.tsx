import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react';

type ToastKind = 'ok' | 'err' | 'info';
interface ToastItem { id: number; message: string; kind: ToastKind; leaving?: boolean }
interface ToastApi { toast: (message: string, kind?: ToastKind, timeout?: number) => void }
const ToastContext = createContext<ToastApi>({ toast: () => undefined });
export function useToast(): ToastApi { return useContext(ToastContext); }

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const seq = useRef(0);
  const remove = useCallback((id: number) => {
    setItems((list) => list.map((item) => item.id === id ? { ...item, leaving: true } : item));
    window.setTimeout(() => setItems((list) => list.filter((item) => item.id !== id)), 280);
  }, []);
  const toast = useCallback((message: string, kind: ToastKind = 'ok', timeout = 3400) => {
    const id = ++seq.current;
    setItems((list) => [...list.slice(-4), { id, message, kind }]);
    window.setTimeout(() => remove(id), timeout);
  }, [remove]);
  const value = useMemo(() => ({ toast }), [toast]);
  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="toast-container" aria-live="assertive">
        {items.map((item) => <div key={item.id} className={`toast ${item.kind}${item.leaving ? ' hide' : ''}`}>{item.message}</div>)}
      </div>
    </ToastContext.Provider>
  );
}
