import { useEffect, useState } from 'react';
import { api } from '../api';
import { ConnectionCard } from './OverviewPage';
import { ModelDirectory } from '../components/ModelDirectory';

export function AccessPage({ tick, onOverview }: { tick: number; onOverview: (o: any) => void }) {
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    Promise.all([api('/admin/api/overview', { signal: controller.signal }), api('/admin/api/providers', { signal: controller.signal }), api('/admin/api/access-info', { signal: controller.signal }), api('/admin/api/models', { signal: controller.signal })])
      .then(([overview, providers, access, catalog]) => { onOverview(overview); setData({ overview, providers: providers.providers || [], access, catalog }); })
      .catch((e) => { if ((e as Error).name !== 'AbortError' && (e as any).status !== 401) setError((e as Error).message); });
    return () => controller.abort();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick]);
  return (
    <>
      <div className="page-head"><div><div className="lead">这里集中提供给其他应用使用的网关地址。OpenAI 客户端只改 <strong>接口基址（Base URL）</strong> 和网关密钥；Anthropic 客户端填根地址。添加服务商后，对应的专属入口会自动出现在下方。</div></div></div>
      {error ? <div className="card load-error"><strong>接入地址加载失败</strong><span>{error}</span></div>
        : !data ? <div className="skeleton" style={{ height: 420, borderRadius: 18 }} />
          : <><ConnectionCard overview={data.overview} providers={data.providers} access={data.access} /><ModelDirectory data={data.catalog} /></>}
    </>
  );
}
