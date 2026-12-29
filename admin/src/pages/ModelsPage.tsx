import { useEffect, useState } from 'react';
import { api } from '../api';
import { ModelDirectory } from '../components/ModelDirectory';

export function ModelsPage({ tick }: { tick: number }) {
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setError(''); setData(null);
    api('/admin/api/models', { signal: controller.signal })
      .then(setData)
      .catch((e) => { if ((e as Error).name !== 'AbortError' && (e as any).status !== 401) setError((e as Error).message); });
    return () => controller.abort();
  }, [tick]);
  return (
    <>
      <div className="page-head"><div><div className="lead">网关当前对外提供的全部模型。搜索、筛选并复制模型名称；点击「测试」检查连通性和延迟，点击「对话测试」进入完整聊天页。</div></div></div>
      {error ? <div className="card load-error"><strong>模型列表加载失败</strong><span>{error}</span></div>
        : !data ? <div className="skeleton" style={{ height: 520, borderRadius: 18 }} />
          : <ModelDirectory data={data} />}
    </>
  );
}
