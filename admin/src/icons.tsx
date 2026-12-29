import type { CSSProperties, ReactElement } from 'react';

type IconName = 'requests' | 'tokens' | 'cost' | 'latency' | 'calendar' | 'trend' | 'shield' | 'refresh' | 'copy' | 'link' | 'chevron' | 'search' | 'plus' | 'close' | 'arrow' | 'github' | 'code' | 'model' | 'server' | 'check' | 'sun' | 'moon' | 'chat' | 'send' | 'stop' | 'trash';

const PATHS: Record<IconName, ReactElement> = {
  requests: <path d="M4 12h5l2.2-6 3.4 12 2.2-6H20" />,
  tokens: <><path d="M12 3 4 7.5v9L12 21l8-4.5v-9L12 3Z" /><path d="m8 9.5 4 2.2 4-2.2M12 11.7V16" /></>,
  cost: <><path d="M12 3v18" /><path d="M16.5 7.2c-.7-1.3-2.3-2-4.2-2-2.6 0-4.4 1.3-4.4 3.3 0 4.8 8.7 2.4 8.7 7 0 2-1.9 3.3-4.5 3.3-2.1 0-3.8-.8-4.7-2.3" /></>,
  latency: <><circle cx="12" cy="13" r="8" /><path d="M12 9v4l2.6 1.6M9 2h6" /></>,
  calendar: <><rect x="3.5" y="5" width="17" height="15" rx="2" /><path d="M7.5 3v4M16.5 3v4M3.5 10h17M8 14h2M14 14h2M8 17h2M14 17h2" /></>,
  trend: <><path d="M4 19V5M4 19h16" /><path d="m7 15 4-4 3 2 5-6" /></>,
  shield: <><path d="M12 3 4.5 6v6c0 4.2 3.1 7.4 7.5 9 4.4-1.6 7.5-4.8 7.5-9V6L12 3Z" /><path d="m8.8 12 2.2 2.2 4.2-4.4" /></>,
  refresh: <><path d="M20 11a8 8 0 1 0-2.3 6.3M20 5v6h-6" /></>,
  copy: <><rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15V6a2 2 0 0 1 2-2h9" /></>,
  link: <><path d="M10 13a5 5 0 0 0 7.1 0l2-2a5 5 0 0 0-7.1-7.1l-1.1 1.1" /><path d="M14 11a5 5 0 0 0-7.1 0l-2 2A5 5 0 0 0 12 20.1l1.1-1.1" /></>,
  chevron: <path d="m6 9 6 6 6-6" />,
  search: <><circle cx="10.5" cy="10.5" r="6.5" /><path d="m16 16 4 4" /></>,
  plus: <path d="M12 5v14M5 12h14" />,
  close: <path d="m6 6 12 12M18 6 6 18" />,
  arrow: <path d="M5 12h14m-6-6 6 6-6 6" />,
  github: <><path d="M4 5h16v14H4zM8 9h8M8 13h8M8 17h4" /></>,
  code: <path d="m8 8-4 4 4 4M16 8l4 4-4 4M13 5l-2 14" />,
  model: <><path d="M12 3 3 8l9 5 9-5-9-5Z" /><path d="m3 12 9 5 9-5M3 16l9 5 9-5" /></>,
  server: <><rect x="4" y="4" width="16" height="7" rx="1.5" /><rect x="4" y="13" width="16" height="7" rx="1.5" /><path d="M8 7.5h.01M8 16.5h.01" /></>,
  check: <path d="m5 12 4.2 4.2L19 6.5" />,
  sun: <><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></>,
  moon: <path d="M20.5 14.2A8.5 8.5 0 0 1 9.8 3.5a8.5 8.5 0 1 0 10.7 10.7Z" />,
  chat: <><path d="M4 5h16v11H9l-5 4V5Z" /><path d="M8 9h8M8 12h5" /></>,
  send: <><path d="m3 11 18-8-8 18-2-7-8-3Z" /><path d="m11 14 10-11" /></>,
  stop: <rect x="6" y="6" width="12" height="12" rx="2" />,
  trash: <><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6" /></>,
};

export function Icon({ name, className, style, size }: { name: IconName; className?: string; style?: CSSProperties; size?: number }) {
  return (
    <svg className={className} style={style} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {PATHS[name]}
    </svg>
  );
}

export function NavIcon({ name }: { name: IconName }) {
  const paths: Partial<Record<IconName, ReactElement>> = {
    requests: <path d="M4 13h6V4H4zm10 7h6v-9h-6zM4 20h6v-4H4zm10-16v6h6V4z" />,
    trend: <path d="M4 20V10m6 10V4m6 16v-7m6 7V8" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" />,
    github: <path d="M5 4h14v16H5zM8 8h8M8 12h8M8 16h5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />,
    model: <path d="M12 3 3 8l9 5 9-5-9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />,
    shield: <path d="M4 7h10m3 0h3M4 17h3m3 0h10M14 4v6M7 14v6" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />,
    chat: <path d="M4 5h16v11H9l-5 4V5Z" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />,
  };
  return <svg viewBox="0 0 24 24" aria-hidden="true">{paths[name] ?? PATHS[name]}</svg>;
}

export type { IconName };
