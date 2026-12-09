import { useEffect, useState } from 'react';
import {
  Badge, Button, CodeBlock, CodeDiff, FilterBar, ItemRow, PageHeader, PageShell, SectionPanel, StatusBanner,
  defineChronaPage, useConfirmation, useLocale, useModuleHost, useModuleMutation, useModuleQuery, Stack,
} from '@chrona/web-ui';
import type { Comparison, Offer, Workspace } from './catalog';

export default defineChronaPage(function AppStore() {
  const zh = useLocale() === 'zh-CN';
  const t = (en: string, cn: string) => zh ? cn : en;
  const [search, setSearch] = useState('');
  const [expanded, setExpanded] = useState<string>();
  const confirm = useConfirmation();
  const host = useModuleHost();
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [checkFailures, setCheckFailures] = useState<string[]>([]);
  const catalog = useModuleQuery<{ items: Offer[] }>('catalog', undefined, {
    refetchOnWindowFocus: 'always', refetchOnMount: 'always',
  });
  const install = useModuleMutation('install', { onSettled: () => catalog.refetch() });
  const uninstall = useModuleMutation<{ approvalId: string }>('uninstall');
  const update = useModuleMutation<{ item: Offer }>('update', { onSettled: () => catalog.refetch() });
  const comparison = useModuleMutation<{ files: Comparison[] }>('compare');
  const exported = useModuleMutation<{ path: string }>('export');
  const source = useModuleMutation<Workspace>('workspace');
  const checkUpdates = async () => {
    setCheckingUpdates(true);
    setCheckFailures([]);
    try {
      const { data } = await catalog.refetch();
      const installed = data?.items.filter(item => item.activeHash) ?? [];
      const failures: string[] = [];
      for (let index = 0; index < installed.length; index += 4) {
        await Promise.all(installed.slice(index, index + 4).map(async item => {
          try { await host.call('check-update', { name: item.name }); }
          catch (error) { console.error('Store update check failed', item.name, error); failures.push(item.name); }
        }));
      }
      setCheckFailures(failures);
      await catalog.refetch();
    } finally { setCheckingUpdates(false); }
  };
  const requestUpdate = async (item: Offer, title: string) => {
    if (!await confirm({
      title: t(`Update ${title}?`, `更新 ${title}？`),
      message: t(`Apply verified official commit ${item.latestCommit?.slice(0, 12)} to the installed app. Chrona will review any new permissions or migration.`,
        `将已核验的官方提交 ${item.latestCommit?.slice(0, 12)} 应用于当前应用。新增权限或数据迁移由 Chrona 审批。`),
      action: t('Request update', '申请更新'),
    })) return;
    update.mutate({ name: item.name, moduleId: item.removableModuleId, activeHash: item.activeHash, commit: item.latestCommit });
  };
  const requestUninstall = async (moduleId: string, title: string) => {
    if (!await confirm({
      title: t(`Uninstall ${title}?`, `卸载 ${title}？`),
      message: t('This opens an approval to delete the app and its data. Chrona backs up the app before deletion.',
        '此操作会申请删除应用及其数据。Chrona 会在删除前备份应用。'),
      action: t('Request uninstall', '申请卸载'), danger: true,
    })) return;
    uninstall.mutate({ moduleId });
  };
  const shouldPoll = catalog.data?.items.some(item => item.status === 'checking') ?? false;
  const refetch = catalog.refetch;
  useEffect(() => {
    if (!shouldPoll) return;
    const timer = window.setInterval(() => void refetch(), 2_000);
    return () => window.clearInterval(timer);
  }, [shouldPoll, refetch]);
  const term = search.trim().toLocaleLowerCase();
  const items = catalog.data?.items.filter(item => [item.title, item.titleZh, item.name, item.description, item.descriptionEn,
    item.category, item.categoryZh].some(text => text?.toLocaleLowerCase().includes(term))) ?? [];
  const status = {
    unavailable: t('Unavailable for installation', '暂不可安装'),
    checking: t('Checking release', '正在检查发行材料'),
    pending_approval: t('Awaiting approval', '等待审批'),
    installed: t('Installed', '已安装'),
    inactive: t('Installed · inactive', '已安装 · 未启用'),
    rejected: t('Installation declined or failed', '安装被拒绝或检查失败'),
    unconfirmed: t('Submission outcome unconfirmed', '提交结果待确认'),
  };
  const updateLabels = {
    unchecked: t('Updates unchecked', '尚未检查更新'),
    current: t('Up to date', '已是最新版本'), available: t('Update available', '有可用更新'),
    local: t('Local changes', '本地有改动'), modified: t('Official update · Local changes', '有官方更新 · 本地有改动'), unknown: t('No matching official release', '未匹配官方版本'),
    unavailable: t('Update unavailable', '暂不可更新'), check_failed: t('Check failed', '检查更新失败'),
  };
  const refresh = () => void checkUpdates();
  return <PageShell width="standard">
    <PageHeader level={1} title={t('App Store', '应用商店')}
      actions={<Button size="sm" onClick={refresh} loading={checkingUpdates} disabled={catalog.isFetching || checkingUpdates}>{t('Check updates', '检查更新')}</Button>}
      filters={<FilterBar searchValue={search} onSearchChange={setSearch} searchLabel={t('Search apps', '搜索应用')}
        searchPlaceholder={t('Name, category, or description', '名称、分类或简介')} onReset={term ? () => setSearch('') : undefined} />} />
    {catalog.isPending && <div aria-busy="true">{t('Loading catalog…', '正在读取目录…')}</div>}
    {catalog.isError && <StatusBanner tone="danger" title={t('The official catalog is unavailable.', '无法读取官方应用目录。')} />}
    {checkingUpdates && <StatusBanner title={t('Checking official releases…', '正在检查官方版本…')} />}
    {checkFailures.length > 0 && <StatusBanner tone="warning" title={t('Some update checks failed.', '部分应用检查更新失败。')}>{checkFailures.join(', ')}</StatusBanner>}
    {update.error && <StatusBanner tone="danger" title={t('Could not request the update.', '无法申请更新。')}>{update.error.message}</StatusBanner>}
    {install.error && <StatusBanner tone="danger" title={t('Could not complete the installation request.', '未能完成安装请求。')}>{install.error.message}</StatusBanner>}
    {uninstall.error && <StatusBanner tone="danger" title={t('Could not complete the uninstall request.', '未能完成卸载请求。')}>{uninstall.error.message}</StatusBanner>}
    {catalog.data && <SectionPanel title={t('Official apps', '官方应用')} count={items.length} flush>
      {items.length ? <ul className="ui-item-list">{items.map(item => {
        const busy = (install.isPending && install.variables?.name === item.name) || (update.isPending && update.variables?.name === item.name);
        const requirement = zh ? item.requirements : item.requirementsEn ?? item.requirements;
        const description = zh ? item.description : item.descriptionEn ?? item.description;
        const title = zh ? item.titleZh ?? item.title : item.title;
        const category = zh ? item.categoryZh ?? item.category : item.category;
        const open = expanded === item.name;
        const removableModuleId = item.removableModuleId;
        const removalApproval = uninstall.variables?.moduleId === removableModuleId ? uninstall.data?.approvalId : undefined;
        const approvalId = item.approvalId ?? removalApproval;
        const identity = { name: item.name, moduleId: removableModuleId, activeHash: item.activeHash };
        const updateArgs = { ...identity, commit: item.latestCommit };
        const needsReview = item.update === 'local' || item.update === 'modified' || item.update === 'unknown';
        const compared = comparison.variables?.name === item.name && comparison.variables?.activeHash === item.activeHash && comparison.variables?.commit === item.latestCommit;
        const viewedSource = source.variables?.moduleId === removableModuleId && source.variables?.activeHash === item.activeHash;
        const currentWorkspace = (viewedSource ? source.data : undefined) ?? item.workspace;
        const commitLink = item.latestCommit && item.officialUrl?.startsWith('https://github.com/')
          ? `${item.officialUrl.replace(/\.git$/, '')}/commit/${item.latestCommit}` : undefined;
        const uninstallAction = removableModuleId ? { label: t('Uninstall', '卸载'), danger: true,
          disabled: uninstall.isPending || catalog.isError, onClick: () => void requestUninstall(removableModuleId, title) } : undefined;
        return <li key={item.name}><ItemRow title={title} subtitle={open ? undefined : description}
          expanded={open} onClick={() => setExpanded(open ? undefined : item.name)}
          meta={category}
          badge={busy ? <Badge>{t('Downloading…', '正在下载…')}</Badge> : approvalId ? <Badge>{status.pending_approval}</Badge> : item.update && item.update !== 'unchecked' && item.status === 'installed' ?
            <Badge variant={item.update === 'current' ? 'success' : 'warning'}>{updateLabels[item.update]}</Badge> : item.status !== 'available' ?
            <Badge variant={item.status === 'installed' ? 'success' : item.status === 'rejected' ? 'danger' : 'neutral'}>{status[item.status]}</Badge> :
            item.missing.length ? <Badge variant="warning">{t('Requires other apps', '缺少依赖')}</Badge> : undefined}
          menuItems={uninstallAction && item.update === 'available' ? [uninstallAction] : undefined}
          primaryAction={approvalId ? <a className="ui-button" data-size="xs" data-variant="primary" href={`/?approval=${encodeURIComponent(approvalId)}`}>
            {t('Review approval', '查看审批')}
          </a> : item.update === 'available' && item.status !== 'checking' ? <Button size="xs" variant="primary" disabled={update.isPending || checkingUpdates || catalog.isError || item.missing.length > 0}
            aria-label={t(`Update ${title}`, `更新 ${title}`)} onClick={() => void requestUpdate(item, title)}>{t('Update', '更新')}</Button> : item.status === 'available' ? <Button size="xs" variant="outline" loading={busy}
            disabled={install.isPending || item.missing.length > 0 || catalog.isError}
            aria-label={t(`Install ${title}`, `安装 ${title}`)}
            onClick={() => install.mutate({ name: item.name, commit: item.commit })}>{t('Install', '安装')}</Button> : removableModuleId ?
            <Button size="xs" variant="outline" disabled={uninstall.isPending || catalog.isError}
              aria-label={t(`Uninstall ${title}`, `卸载 ${title}`)}
              onClick={() => void requestUninstall(removableModuleId, title)}>{t('Uninstall', '卸载')}</Button> : undefined}>
          <p>{description}</p>
          {item.activeHash && item.update && <Stack>
            <p>{updateLabels[item.update]}{currentWorkspace && ` · ${t('Installed source commit', '已安装源码提交')} ${currentWorkspace.sourceCommit.slice(0, 12)}`}</p>
            {item.latestCommit && <p>{t('Official commit', '官方提交')} {commitLink
              ? <a href={commitLink} target="_blank" rel="noreferrer">{item.latestCommit.slice(0, 12)}</a> : item.latestCommit.slice(0, 12)}</p>}
            {item.updateError && <StatusBanner tone="warning" title={item.updateError} />}
            {needsReview && <StatusBanner tone="warning" title={t('The current version stays active while you review or merge changes.', '核对或合并改动期间，当前版本继续运行。')} />}
            <Stack row>
              {item.latestCommit && <Button size="xs" disabled={comparison.isPending || checkingUpdates} onClick={() => comparison.mutate(updateArgs)}>{t('Compare changes', '查看差异')}</Button>}
              <Button size="xs" disabled={source.isPending || checkingUpdates} onClick={() => source.mutate(identity)}>{t('Open Git workspace', '打开 Git 工作区')}</Button>
              <Button size="xs" disabled={exported.isPending} onClick={() => exported.mutate(identity)}>{t('Export installed version', '导出当前版本')}</Button>
              <a href={`/modules/${encodeURIComponent(removableModuleId ?? '')}`}>{t('Manage app', '管理应用')}</a>
            </Stack>
            {viewedSource && source.error && <StatusBanner tone="danger" title={source.error.message} />}
            {viewedSource && currentWorkspace && <SectionPanel title={t('Git workspace on the Chrona host', 'Chrona 主机上的 Git 工作区')}>
              <CodeBlock code={`${currentWorkspace.repository}\n${t('Installed commit', '已安装提交')} ${currentWorkspace.sourceCommit}${item.latestCommit ? `\n${t('Official commit', '官方提交')} ${item.latestCommit}` : ''}`} />
              {currentWorkspace.origin && <p>{currentWorkspace.origin === 'host'
                ? t('Upstream verified by the Chrona host', '上游由 Chrona 主机核验')
                : t('Upstream verified by the Store installation', '上游由商店安装记录核验')} · {currentWorkspace.upstream.branch} · <a href={currentWorkspace.upstream.url}>{t('Upstream repository', '上游仓库')}</a></p>}
              {currentWorkspace.upstreamConfigured === false && <StatusBanner tone="warning" title={t('The existing upstream remote differs from the verified source. Its settings were preserved.', '已有 upstream 与已核验来源不同，原远程配置已保留。')} />}
              {item.latestCommit && needsReview && <p>{t('Share this Git workspace and both commit IDs with your Agent. Ask it to check git status and git log, preserve local changes, and merge the selected official commit. When the merge is ready, submit its full commit ID with author.submit if Author is available.',
                '可把此 Git 工作区和两个提交 ID 发给 Agent。请它先检查 git status 和 git log，保留本地改动，再合并选定的官方提交。合并完成并核对后，如已启用 Author，可用 author.submit 提交完整 commit ID。')}</p>}
            </SectionPanel>}
            {compared && comparison.error && <StatusBanner tone="danger" title={comparison.error.message} />}
            {compared && comparison.data && <SectionPanel title={t('Commit differences', '提交差异')} count={comparison.data.files.length}>
              {comparison.data.files.length ? <Stack>
                <ul>{comparison.data.files.map(file => <li key={file.path}>{file.path} · {file.status === 'added' ? t('Added', '新增') : file.status === 'removed' ? t('Removed', '删除') : t('Changed', '修改')}</li>)}</ul>
                {comparison.data.files.filter(file => file.patch).map(file => <CodeDiff key={file.path} filename={file.path} diff={file.patch!} />)}
              </Stack> : <p>{t('No file differences.', '文件一致。')}</p>}
            </SectionPanel>}
            {exported.variables?.moduleId === removableModuleId && exported.variables?.activeHash === item.activeHash && exported.error && <StatusBanner tone="danger" title={exported.error.message} />}
            {exported.variables?.moduleId === removableModuleId && exported.variables?.activeHash === item.activeHash && exported.data && <StatusBanner tone="success" title={t('Exported to the Chrona host', '已导出到 Chrona 主机')}>{exported.data.path}</StatusBanner>}
          </Stack>}
          {item.submission && <SectionPanel title={t('Submission receipt', '提交回执')}>
            {item.submission.error && <StatusBanner tone="warning" title={item.submission.error} />}
            {item.submission.state === 'unknown' && <StatusBanner tone="warning" title={status.unconfirmed} />}
            <CodeBlock code={`${t('Commit', '提交')} ${item.submission.commit}\n${t('Admission', '准入')} ${item.submission.admissionId}\n${t('Request key', '请求键')} ${item.submission.requestKey}${item.submission.receiptId ? `\n${t('Receipt', '回执')} ${item.submission.receiptId}` : ''}`} />
          </SectionPanel>}
          {item.status === 'unavailable' && item.unavailable && <p>{t(item.unavailableEn ?? item.unavailable, item.unavailable)}</p>}
          {requirement && <p>{requirement}</p>}
          {item.missing.length > 0 && <div>{t('Required active apps', '需要启用的应用')} · {item.missing.join(', ')}</div>}
        </ItemRow></li>;
      })}</ul> : <StatusBanner title={term ? t('No matching apps.', '没有匹配的应用。') : t('No official apps.', '暂无官方应用。')} />}
    </SectionPanel>}
  </PageShell>;
});
