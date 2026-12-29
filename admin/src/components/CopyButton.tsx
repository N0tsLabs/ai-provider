import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { Icon } from '../icons';
import { copyText } from '../utils';
import { useToast } from './Toast';

export function CopyButton({ value, label, compact = false, className = '', style }: { value: string; label: string; compact?: boolean; className?: string; style?: CSSProperties }) {
  const { toast } = useToast();
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | null>(null);
  useEffect(() => () => { if (timer.current) window.clearTimeout(timer.current); }, []);
  async function handleCopy() {
    const ok = await copyText(value);
    if (!ok) {
      toast('浏览器拒绝访问剪贴板，请手动选中并复制。', 'err', 3200);
      return;
    }
    setCopied(true);
    toast(`已复制：${label}`, 'ok', 1800);
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1600);
  }
  return (
    <button type="button" className={`copy-btn${copied ? ' copied' : ''} ${className}`} style={style} onClick={(event) => { event.stopPropagation(); void handleCopy(); }} aria-label={`复制 ${label}`} title={`复制 ${label}`}>
      <Icon name={copied ? 'check' : 'copy'} size={13} />
      {copied ? '已复制' : '复制'}
    </button>
  );
}
