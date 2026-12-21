import { useEffect, useRef, useState } from 'react';
import { Progress, Button, ItemRow, SectionPanel, StatusBanner, useConfirmation, useLocale, useModuleHost } from '@chrona/web-ui';

type Build = { version: string; digest: string; commit: string | null; modified: boolean };
type Status = {
  current: Build; preferences: { source: string }; candidate: (Build & { size: number; notes: string; publishedAt: string }) | null;
  phase: string; waitingFor?: 'http' | 'tasks' | 'database'; received: number; error: string | null;
};
const pending = ['checking', 'downloading', 'waiting', 'switching'];
export function KernelUpdate() {
  const host = useModuleHost(), confirm = useConfirmation(), zh = useLocale() === 'zh-CN';
  const t = (en: string, cn: string) => zh ? cn : en;
  const [state, setState] = useState<Status>(), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const request = useRef(0);
  async function send(action: string, digest?: string) {
    const id = ++request.current;
    if (action !== 'status') setBusy(true);
    try {
      const result = await host.call('kernel-update', { action, ...(digest ? { digest } : {}) }) as Status;
      if (id !== request.current) return;
      setState(result);
      setError('');
    } catch (cause) {
      if (id === request.current) setError(String(cause));
    } finally { if (id === request.current) setBusy(false); }
  }
  const phase = state?.phase ?? 'idle', item = state?.candidate;
  useEffect(() => { void send('status'); return () => { request.current++; }; }, []);
  useEffect(() => {
    if (busy || !state || phase === 'unsupported') return;
    let stopped = false;
    const delay = pending.includes(phase) ? 2000 : 60_000;
    async function poll() {
      await send('status');
      if (!stopped) timer = window.setTimeout(poll, delay);
    }
    let timer = window.setTimeout(poll, delay);
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [busy, phase, !!state]);
  const label = (build: Build) => `${build.version} · ${build.commit?.slice(0, 8) ?? 'local'}${build.modified ? ' *' : ''} · ${build.digest.slice(0, 10)}`;
  const source = state?.preferences.source === 'official' ? t('Official', '官方源') : state?.preferences.source;
  const messages: Record<string, string> = {
    idle: t('Check for a newer build', '可检查新版本'), current: t('Up to date', '已是最新版本'),
    checking: t('Checking…', '正在检查…'), downloading: t('Downloading and verifying…', '正在下载并验证…'),
    available: t('Update available', '有可用更新'), ready: t('Ready to install', '已下载，等待安装'),
    waiting: state?.waitingFor === 'http' ? t('Waiting for requests and transfers to finish', '等待请求和文件传输结束')
      : state?.waitingFor === 'database' ? t('Waiting for calls and writes to settle', '等待调用和写入完成')
      : t('Waiting for tasks to finish', '等待当前任务结束后自动切换'), switching: t('Restarting…', '正在重启…'),
    updated: t('Update installed', '更新已生效'), unsupported: t('Managed externally', '由外部管理'), failed: t('Update failed', '更新失败'),
  };
  async function install() {
    if (!item) return;
    const action = t('Install when idle', '空闲时安装');
    if (await confirm({ title: t('Update Chrona?', '更新 Chrona 内核？'), action,
      message: `${source} · ${label(item)}\n${t('Chrona will restart after current tasks finish.', '现有任务结束后，Chrona 会自动重启。')}` })) {
      await send('apply', item.digest);
    }
  }
  const reconnect = error && ['waiting', 'switching'].includes(phase);
  return <SectionPanel title={t('System update', '系统更新')} action={phase !== 'unsupported' && !pending.includes(phase) &&
    <Button size="sm" loading={busy} onClick={() => void send(state ? 'check' : 'status')}>{t('Check kernel', '检查内核更新')}</Button>}>
    {state && <ItemRow title={`Chrona ${label(state.current)}`} subtitle={source} meta={<span role="status">{reconnect ? t('Reconnecting…', '正在重新连接…') : messages[phase]}</span>}
      primaryAction={pending.includes(phase) && phase !== 'switching' && !reconnect && <Button size="sm" disabled={busy} onClick={() => void send('cancel')}>{t('Cancel', '取消更新')}</Button>} />}
    {item && <ItemRow title={label(item)} subtitle={item.notes || new Date(item.publishedAt).toLocaleString(zh ? 'zh-CN' : 'en-US')}
      meta={`${(item.size / 1048576).toFixed(1)} MB`}
      primaryAction={!pending.includes(phase) && <>
        {phase === 'available' && <Button size="sm" disabled={busy} onClick={() => void send('download', item.digest)}>{t('Download', '仅下载')}</Button>}
        <Button size="sm" variant="primary" disabled={busy} onClick={() => void install()}>{t('Install when idle', '空闲时安装')}</Button>
      </>} />}
    {phase === 'downloading' && item && <Progress aria-label={messages.downloading} max={item.size} value={state!.received} />}
    {!reconnect && (error || state?.error) && <StatusBanner tone="warning" title={t('Update unavailable', '暂时无法更新')}>{error || state?.error}</StatusBanner>}
  </SectionPanel>;
}
