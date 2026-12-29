import { useEffect, useState } from 'react';
import { api } from '../api';
import { AccessEssentials } from '../components/AccessEssentials';

export function AccessPage({ tick, onOverview }: { tick: number; onOverview: (o: any) => void }) {
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    Promise.all([api('/admin/api/overview', { signal: controller.signal }), api('/admin/api/providers', { signal: controller.signal }), api('/admin/api/access-info', { signal: controller.signal })])
      .then(([overview, providers, access]) => { onOverview(overview); setData({ providers: providers.providers || [], keys: access.clientKeys || [] }); })
      .catch((e) => { if ((e as Error).name !== 'AbortError' && (e as any).status !== 401) setError((e as Error).message); });
    return () => controller.abort();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick]);
  return (
    <>
      <div className="page-head"><div><div className="lead">只需复制下面的接口地址和网关 API Key，填进对应的客户端即可。服务商相关配置在「服务商」页面完成。</div></div></div>
      {error ? <div className="card load-error"><strong>接入地址加载失败</strong><span>{error}</span></div>
        : !data ? <div className="skeleton" style={{ height: 260, borderRadius: 18 }} />
          : <AccessEssentials clientKeys={data.keys} onKeysChange={(keys) => setData((prev: any) => ({ ...prev, keys }))} providers={data.providers} />}
    </>
  );
}
