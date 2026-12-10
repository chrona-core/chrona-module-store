import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertCircle, ArrowUpCircle, Download, ExternalLink, Package, RefreshCw, Store,
} from 'lucide-react';
import {
  AlertDialog, Badge, Button, CodeBlock, CodeDiff, CollapsedText, Dialog, FilterBar, List, PageGrid, PageHeader, PageShell,
  RowActionMenu, SectionPanel, Select, Stack, StatusBanner,
  defineChronaPage, useConfirmation, useLocale, useModuleHost, useModuleMutation, useModuleQuery,
} from '@chrona/web-ui';
import type { Comparison, Offer, UpdateNotes, Workspace } from './catalog';
import { storeIcons } from './icons';

type UpdateTarget = { name: string; moduleId: string; activeHash: string; commit: string };
type StatusFilter = 'all' | 'installed' | 'available' | 'updates';
type CategoryTone = 'core' | 'productivity' | 'providers' | 'dev' | 'connectivity';

function categoryTone(category: string): CategoryTone {
  switch (category) {
    case 'Core': return 'core';
    case 'Productivity': return 'productivity';
    case 'Providers': return 'providers';
    case 'Developer tools': return 'dev';
    case 'Connectivity': return 'connectivity';
    default: return 'core';
  }
}

function AppIcon({ icon, category, size = 18 }: { icon?: string; category: string; size?: number }) {
  const Icon = storeIcons.get(icon ?? '') ?? Package;
  return <span className="store-card-icon" data-tone={categoryTone(category)} aria-hidden="true">
    <Icon size={size} strokeWidth={1.8} />
  </span>;
}

function StoreCard({
  idPrefix, item, title, category, description, badge, action, onDetails, uninstallAction, approvalId, t,
}: {
  idPrefix: string;
  item: Offer;
  title: string;
  category: string;
  description: string;
  badge?: React.ReactNode;
  action?: React.ReactNode;
  onDetails: () => void;
  uninstallAction?: { label: string; danger: boolean; disabled: boolean; onClick: () => void };
  approvalId?: string;
  t: (en: string, cn: string) => string;
}) {
  const headingId = `${idPrefix}-${item.name}`;
  return <section
    className="store-card"
    aria-labelledby={headingId}
    data-status={item.status}
    data-update={item.update}
  >
    <div className="store-card-head">
      <div className="store-card-lead">
        <AppIcon icon={item.icon} category={item.category} />
        <div className="store-card-identity">
          <h3 id={headingId} className="store-card-title">{title}</h3>
          <span className="store-card-category">{category}</span>
        </div>
      </div>
      {badge && <div className="store-card-badge">{badge}</div>}
    </div>
    <p className="store-card-desc">{description}</p>
    {item.missing.length > 0 && <div className="store-card-req">
      <AlertCircle size={13} aria-hidden="true" />
      <span>{t('Requires', '需要启用')} · {item.missing.join(', ')}</span>
    </div>}
    <div className="store-card-footer">
      <div className="store-card-secondary">
        <Button size="xs" variant="ghost" aria-haspopup="dialog" onClick={onDetails}>{t('Details', '详情')}</Button>
        {uninstallAction && !approvalId && <RowActionMenu items={[uninstallAction]} label={t(`More actions for ${title}`, `${title}的更多操作`)} />}
      </div>
      {action && <div className="store-card-primary">{action}</div>}
    </div>
  </section>;
}

export default defineChronaPage(function AppStore() {
  const zh = useLocale() === 'zh-CN';
  const t = (en: string, cn: string) => zh ? cn : en;
  const idPrefix = useId();
  const [search, setSearch] = useState('');
  const [selectedCategory, setSelectedCategory] = useState('all');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [details, setDetails] = useState<string>();
  const [review, setReview] = useState<{ title: string; target: UpdateTarget }>();
  const cancelUpdate = useRef<HTMLButtonElement>(null);
  const confirm = useConfirmation();
  const host = useModuleHost();
  const embedded = host.props?.embedded === true;
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [checkFailures, setCheckFailures] = useState<string[]>([]);
  const catalog = useModuleQuery<{ items: Offer[] }>('catalog', undefined, {
    refetchOnWindowFocus: 'always', refetchOnMount: 'always',
  });
  const install = useModuleMutation('install', { onSettled: () => catalog.refetch() });
  const uninstall = useModuleMutation<{ approvalId: string }>('uninstall');
  const update = useModuleMutation<{ item: Offer }>('update', { onSettled: () => catalog.refetch() });
  const notes = useModuleQuery<UpdateNotes>('update-notes', review?.target, { enabled: Boolean(review), retry: false });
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

  const reviewUpdate = (item: Offer, title: string) => {
    if (item.removableModuleId && item.activeHash && item.latestCommit) {
      setReview({ title, target: { name: item.name, moduleId: item.removableModuleId, activeHash: item.activeHash, commit: item.latestCommit } });
    }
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

  const allItems = catalog.data?.items ?? [];

  const categories = useMemo(() => {
    const counts = new Map<string, { value: string; label: string; count: number }>();
    for (const item of allItems) {
      const existing = counts.get(item.category);
      if (existing) existing.count += 1;
      else counts.set(item.category, { value: item.category, label: zh ? item.categoryZh ?? item.category : item.category, count: 1 });
    }
    return [{ value: 'all', label: t('All', '全部'), count: allItems.length }, ...counts.values()];
  }, [allItems, zh]);

  const installedCount = allItems.filter(item => item.status === 'installed' || item.status === 'inactive').length;
  const updateCount = allItems.filter(item => item.update === 'available' && item.status !== 'checking').length;

  const term = search.trim().toLocaleLowerCase();
  const hasFilters = Boolean(term) || selectedCategory !== 'all' || statusFilter !== 'all';
  const items = allItems.filter(item => {
    if (selectedCategory !== 'all' && item.category !== selectedCategory) return false;
    if (statusFilter === 'installed' && item.status !== 'installed' && item.status !== 'inactive') return false;
    if (statusFilter === 'available' && item.status !== 'available') return false;
    if (statusFilter === 'updates' && item.update !== 'available') return false;
    if (!term) return true;
    return [item.title, item.titleZh, item.name, item.description, item.descriptionEn, item.category, item.categoryZh]
      .some(text => text?.toLocaleLowerCase().includes(term));
  });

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
    current: t('Up to date', '已是最新版本'),
    available: t('Update available', '有可用更新'),
    local: t('Local changes', '本地有改动'),
    modified: t('Official update · Local changes', '有官方更新 · 本地有改动'),
    unknown: t('No matching official release', '未匹配官方版本'),
    unavailable: t('Update unavailable', '暂不可更新'),
    check_failed: t('Check failed', '检查更新失败'),
  };

  const statusOptions = [
    { value: 'all', label: t('All statuses', '全部状态') },
    { value: 'installed', label: t('Installed', '已安装') },
    { value: 'available', label: t('Available', '可安装') },
    { value: 'updates', label: t('Updates available', '有可用更新') },
  ];

  const headerBadge = catalog.data
    ? updateCount > 0
      ? <Badge variant="warning">{t(`${updateCount} update${updateCount > 1 ? 's' : ''}`, `${updateCount} 个可更新`)}</Badge>
      : <Badge variant="accent">{t(`${installedCount} / ${allItems.length} installed`, `已安装 ${installedCount} / ${allItems.length}`)}</Badge>
    : undefined;

  const activeDetailsItem = details ? allItems.find(item => item.name === details) : undefined;
  const refresh = () => void checkUpdates();

  const updateAction = <Button size="sm" variant="outline" onClick={refresh} loading={checkingUpdates} disabled={catalog.isFetching || checkingUpdates}>
    {!checkingUpdates && <RefreshCw size={14} aria-hidden="true" />}
    {t('Check updates', '检查更新')}
  </Button>;
  const categoryFilters = allItems.length > 0 && <div className="store-category-bar" role="group" aria-label={t('Categories', '应用分类')}>
    {categories.map(cat => <button
      key={cat.value}
      type="button"
      className="store-category-pill"
      aria-pressed={selectedCategory === cat.value}
      onClick={() => setSelectedCategory(cat.value)}
    >
      <span>{cat.label}</span>
      <span className="store-category-count">{cat.count}</span>
    </button>)}
  </div>;
  const filters = <FilterBar
    searchValue={search}
    onSearchChange={setSearch}
    searchLabel={t('Search apps', '搜索应用')}
    searchPlaceholder={t('Name, category, or description', '名称、分类或简介')}
    onReset={hasFilters ? () => { setSearch(''); setSelectedCategory('all'); setStatusFilter('all'); } : undefined}
    meta={catalog.data ? t(`${items.length} of ${allItems.length} apps`, `显示 ${items.length} / ${allItems.length} 个应用`) : undefined}
  >
    <Select
      label={t('Status', '状态')}
      hideLabel
      value={statusFilter}
      onChange={value => setStatusFilter(value as StatusFilter)}
      options={statusOptions}
    />
  </FilterBar>;

  return <PageShell width={embedded ? 'full' : 'standard'}>
    {embedded ? <header className="store-embedded-toolbar">
      <div className="store-embedded-actions">{headerBadge}{updateAction}</div>
      {categoryFilters}
      {filters}
    </header> : <PageHeader
      level={1}
      title={t('App Store', '应用商店')}
      description={t('Browse official Chrona apps, install releases, and keep them up to date.', '浏览 Chrona 官方应用目录，安装发行版本并检查更新。')}
      badge={headerBadge}
      actions={updateAction}
      tabs={categoryFilters}
      filters={filters}
    />}

    {catalog.isPending && <div aria-busy="true" aria-label={t('Loading catalog…', '正在读取目录…')}>
      <PageGrid columns="equal">
        {[0, 1, 2, 3, 4, 5].map(slot => <div key={slot} className="store-skeleton-card">
          <div className="store-skeleton-head">
            <div className="store-skeleton-icon" />
            <div className="store-skeleton-lines">
              <div className="store-skeleton-line" data-short="true" />
              <div className="store-skeleton-line" />
            </div>
          </div>
          <div className="store-skeleton-line" />
        </div>)}
      </PageGrid>
    </div>}

    {catalog.isError && <StatusBanner tone="danger" title={t('The official catalog is unavailable.', '无法读取官方应用目录。')} />}
    {checkingUpdates && <StatusBanner tone="info" title={t('Checking official releases…', '正在检查官方版本…')} />}
    {checkFailures.length > 0 && <StatusBanner tone="warning" title={t('Some update checks failed.', '部分应用检查更新失败。')}>{checkFailures.join(', ')}</StatusBanner>}
    {update.error && <StatusBanner tone="danger" title={t('Could not request the update.', '无法申请更新。')}>{update.error.message}</StatusBanner>}
    {install.error && <StatusBanner tone="danger" title={t('Could not complete the installation request.', '未能完成安装请求。')}>{install.error.message}</StatusBanner>}
    {uninstall.error && <StatusBanner tone="danger" title={t('Could not complete the uninstall request.', '未能完成卸载请求。')}>{uninstall.error.message}</StatusBanner>}

    {catalog.data && (items.length ? <PageGrid columns="equal">{items.map(item => {
      const busy = (install.isPending && install.variables?.name === item.name) || (update.isPending && update.variables?.name === item.name);
      const description = zh ? item.description : item.descriptionEn ?? item.description;
      const title = zh ? item.titleZh ?? item.title : item.title;
      const category = zh ? item.categoryZh ?? item.category : item.category;
      const removableModuleId = item.removableModuleId;
      const removalApproval = uninstall.variables?.moduleId === removableModuleId ? uninstall.data?.approvalId : undefined;
      const approvalId = item.approvalId ?? removalApproval;
      const uninstallAction = removableModuleId ? {
        label: t('Uninstall', '卸载'), danger: true,
        disabled: uninstall.isPending || catalog.isError, onClick: () => void requestUninstall(removableModuleId, title),
      } : undefined;
      const badge = busy ? <Badge variant="info">{t('Submitting…', '正在提交…')}</Badge>
        : approvalId ? <Badge variant="warning">{status.pending_approval}</Badge>
          : item.update && item.update !== 'unchecked' && item.status === 'installed'
            ? <Badge variant={item.update === 'current' ? 'success' : 'warning'}>{updateLabels[item.update]}</Badge>
            : item.status !== 'available'
              ? <Badge variant={item.status === 'installed' ? 'success' : item.status === 'rejected' ? 'danger' : 'neutral'}>{status[item.status]}</Badge>
              : item.missing.length ? <Badge variant="warning">{t('Requires other apps', '缺少依赖')}</Badge> : undefined;

      const primaryAction = approvalId
        ? <a className="ui-button" data-size="xs" data-variant="primary" href={`/?approval=${encodeURIComponent(approvalId)}`}>
          {t('Review approval', '查看审批')}
        </a>
        : item.update === 'available' && item.status !== 'checking'
          ? <Button size="xs" variant="primary" disabled={update.isPending || checkingUpdates || catalog.isError || item.missing.length > 0}
            aria-label={t(`Update ${title}`, `更新 ${title}`)} aria-haspopup="dialog" onClick={() => reviewUpdate(item, title)}>
            <ArrowUpCircle size={13} aria-hidden="true" />
            {t('Update', '更新')}
          </Button>
          : item.status === 'available'
            ? <Button size="xs" variant="secondary" className="store-install-btn" loading={busy}
              disabled={install.isPending || item.missing.length > 0 || catalog.isError}
              aria-label={t(`Install ${title}`, `安装 ${title}`)}
              onClick={() => install.mutate({ name: item.name, commit: item.commit })}>
              {!busy && <Download size={13} aria-hidden="true" />}
              {t('Install', '安装')}
            </Button>
            : undefined;

      return <StoreCard
        key={item.name}
        idPrefix={idPrefix}
        item={item}
        title={title}
        category={category}
        description={description}
        badge={badge}
        action={primaryAction}
        onDetails={() => setDetails(item.name)}
        uninstallAction={uninstallAction}
        approvalId={approvalId}
        t={t}
      />;
    })}</PageGrid> : <StatusBanner title={hasFilters ? t('No matching apps.', '没有匹配的应用。') : t('No official apps.', '暂无官方应用。')}
      action={hasFilters ? <Button size="xs" variant="outline" onClick={() => { setSearch(''); setSelectedCategory('all'); setStatusFilter('all'); }}>{t('Reset filters', '重置筛选')}</Button> : undefined} />)}

    {activeDetailsItem && (() => {
      const item = activeDetailsItem;
      const title = zh ? item.titleZh ?? item.title : item.title;
      const category = zh ? item.categoryZh ?? item.category : item.category;
      const description = zh ? item.description : item.descriptionEn ?? item.description;
      const requirement = zh ? item.requirements : item.requirementsEn ?? item.requirements;
      const removableModuleId = item.removableModuleId;
      const identity = { name: item.name, moduleId: removableModuleId, activeHash: item.activeHash };
      const updateArgs = { ...identity, commit: item.latestCommit };
      const needsReview = item.update === 'local' || item.update === 'modified' || item.update === 'unknown';
      const compared = comparison.variables?.name === item.name && comparison.variables?.activeHash === item.activeHash && comparison.variables?.commit === item.latestCommit;
      const viewedSource = source.variables?.moduleId === removableModuleId && source.variables?.activeHash === item.activeHash;
      const currentWorkspace = (viewedSource ? source.data : undefined) ?? item.workspace;
      const commitLink = item.latestCommit && item.officialUrl?.startsWith('https://github.com/')
        ? `${item.officialUrl.replace(/\.git$/, '')}/commit/${item.latestCommit}` : undefined;
      const detailBadge = item.update && item.update !== 'unchecked' && item.status === 'installed'
        ? <Badge variant={item.update === 'current' ? 'success' : 'warning'}>{updateLabels[item.update]}</Badge>
        : item.status !== 'available'
          ? <Badge variant={item.status === 'installed' ? 'success' : item.status === 'rejected' ? 'danger' : 'neutral'}>{status[item.status]}</Badge>
          : undefined;

      return <Dialog open title={title} closeLabel={t('Close', '关闭')} onClose={() => setDetails(undefined)}>
        <Stack>
          <div className="store-detail-hero">
            <AppIcon icon={item.icon} category={item.category} size={20} />
            <div className="store-detail-hero-copy">
              <div className="store-detail-hero-meta">
                <Badge variant="neutral">{category}</Badge>
                {detailBadge}
              </div>
              <p>{description}</p>
            </div>
          </div>

          {item.activeHash && item.update && <Stack>
            <div className="store-detail-kv">
              <div className="store-detail-kv-row">
                <span className="store-detail-kv-label">{t('Version status', '版本状态')}</span>
                <span className="store-detail-kv-value">{updateLabels[item.update]}</span>
              </div>
              {currentWorkspace && <div className="store-detail-kv-row">
                <span className="store-detail-kv-label">{t('Installed source commit', '已安装源码提交')}</span>
                <code className="store-detail-kv-value">{currentWorkspace.sourceCommit.slice(0, 12)}</code>
              </div>}
              {item.latestCommit && <div className="store-detail-kv-row">
                <span className="store-detail-kv-label">{t('Official commit', '官方提交')}</span>
                <span className="store-detail-kv-value">
                  {commitLink
                    ? <a href={commitLink} target="_blank" rel="noreferrer">{item.latestCommit.slice(0, 12)}</a>
                    : <code>{item.latestCommit.slice(0, 12)}</code>}
                </span>
              </div>}
            </div>
            {item.updateError && <StatusBanner tone="warning" title={item.updateError} />}
            {needsReview && <StatusBanner tone="warning" title={t('The current version stays active while you review or merge changes.', '核对或合并改动期间，当前版本继续运行。')} />}
            <div className="store-detail-actions">
              {item.latestCommit && <Button size="xs" variant="outline" disabled={comparison.isPending || checkingUpdates} onClick={() => comparison.mutate(updateArgs)}>{t('Compare changes', '查看差异')}</Button>}
              <Button size="xs" variant="outline" disabled={source.isPending || checkingUpdates} onClick={() => source.mutate(identity)}>{t('Open Git workspace', '打开 Git 工作区')}</Button>
              <Button size="xs" variant="outline" disabled={exported.isPending} onClick={() => exported.mutate(identity)}>{t('Export installed version', '导出当前版本')}</Button>
              <a className="ui-button" data-size="xs" data-variant="ghost" href={`/modules/${encodeURIComponent(removableModuleId ?? '')}`}>
                {t('Manage app', '管理应用')}
                <ExternalLink size={12} aria-hidden="true" />
              </a>
            </div>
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
                <ul className="store-diff-list">{comparison.data.files.map(file => <li key={file.path}>
                  <span className="store-diff-path">{file.path} · {file.status === 'added' ? t('Added', '新增') : file.status === 'removed' ? t('Removed', '删除') : t('Changed', '修改')}</span>
                </li>)}</ul>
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

          {item.status === 'unavailable' && item.unavailable && <StatusBanner tone="neutral" title={t(item.unavailableEn ?? item.unavailable, item.unavailable)} />}
          {requirement && <StatusBanner tone="info" title={requirement} />}
          {item.missing.length > 0 && <StatusBanner tone="warning" title={`${t('Required active apps', '需要启用的应用')} · ${item.missing.join(', ')}`} />}
        </Stack>
      </Dialog>;
    })()}

    <AlertDialog open={Boolean(review)} title={t(`Update ${review?.title ?? ''}?`, `更新 ${review?.title ?? ''}？`)}
      message={t('Chrona will review any new permissions or data migration.', '新增权限或数据迁移由 Chrona 审批。')}
      onClose={() => setReview(undefined)} initialFocus={cancelUpdate}>
      {review && <>
        <SectionPanel title={t('Update notes', '更新说明')}
          subtitle={notes.data ? `${notes.data.from.slice(0, 12)} → ${review.target.commit.slice(0, 12)}` : review.target.commit.slice(0, 12)}>
          {notes.isPending && <StatusBanner title={t('Loading commit messages…', '正在读取提交说明…')} />}
          {notes.isError && <StatusBanner tone="warning" title={t('Could not load commit messages.', '无法读取提交说明。')}
            action={<Button size="xs" disabled={notes.isFetching} onClick={() => void notes.refetch()}>{t('Retry', '重试')}</Button>} />}
          {notes.data && <List empty={t('No new commit messages.', '没有新的提交说明。')}>
            {notes.data.commits.map(({ commit, message }) => {
              const [subject, ...lines] = message.split('\n');
              const body = lines.join('\n').trim();
              return <Stack key={commit}>
                <Stack row>
                  <strong className="notification-body">{subject || t('Empty commit message', '提交没有说明')}</strong>
                  <code className="muted">{commit.slice(0, 12)}</code>
                </Stack>
                {body && <CollapsedText content={body} limit={240} />}
              </Stack>;
            })}
          </List>}
          {notes.data?.truncated && <p className="muted">{t('Showing the 20 most recent commits in this update.', '仅显示此次更新中最近的 20 个提交。')}</p>}
        </SectionPanel>
        <Stack row className="ui-dialog-actions">
          <Button ref={cancelUpdate} variant="outline" onClick={() => setReview(undefined)}>{t('Cancel', '取消')}</Button>
          <Button variant="primary" disabled={notes.isPending || notes.isFetching || update.isPending} onClick={() => {
            update.mutate(review.target);
            setReview(undefined);
          }}>{t('Request update', '申请更新')}</Button>
        </Stack>
      </>}
    </AlertDialog>
  </PageShell>;
});
