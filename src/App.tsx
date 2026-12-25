import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertCircle, ArrowUpCircle, Download, ExternalLink, Package, RefreshCw, Store,
} from 'lucide-react';
import {
  AlertDialog, Badge, Button, CodeBlock, CodeDiff, CollapsedText, Dialog, FilterBar, Input, List, PageGrid, PageHeader, PageShell,
  RowActionMenu, SectionPanel, Select, Stack, StatusBanner,
  defineChronaPage, useConfirmation, useLocale, useModuleHost, useModuleMutation, useModuleQuery,
} from '@chrona/web-ui';
import type { Comparison, Offer, Publication, Release, UpdateNotes, Workspace } from './catalog';
import { KernelUpdate } from './KernelUpdate';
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

function failedValidation(item: Offer) {
  return item.update === 'validation_failed' || (item.update === 'available' && item.submission?.state === 'rejected' &&
    item.submission.commit === item.latestCommit);
}

function StoreCard({
  idPrefix, item, title, category, description, badge, action, onDetails, menu, approvalId, t,
}: {
  idPrefix: string;
  item: Offer;
  title: string;
  category: string;
  description: string;
  badge?: React.ReactNode;
  action?: React.ReactNode;
  onDetails: () => void;
  menu: React.ComponentProps<typeof RowActionMenu>['items'];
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
        {menu.length > 0 && !approvalId && <RowActionMenu items={menu} label={t(`More actions for ${title}`, `${title}的更多操作`)} />}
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
  const [review, setReview] = useState<{ title: string; target: UpdateTarget; archive?: Offer; retryReceiptId?: string }>();
  const cancelUpdate = useRef<HTMLButtonElement>(null);
  const confirm = useConfirmation();
  const host = useModuleHost();
  const embedded = host.props?.embedded === true;
  const library = host.props.library === true;
  const snapshots = host.props.appStatuses as { name: string; id: string; hash?: string; label: string; problem: boolean }[] | undefined;
  const launchers = (host.props.launchers ?? []) as { module: string; id: string; title: string; description?: string; icon?: string }[];
  const [pageFilter, setPageFilter] = useState('all');
  const launchersByModule = useMemo(() => {
    const byModule = new Map<string, typeof launchers[number] | undefined>();
    for (const page of launchers) {
      if (page.id === 'main' || !byModule.has(page.module)) byModule.set(page.module, page);
      else if (byModule.get(page.module)?.id !== 'main') byModule.set(page.module, undefined);
    }
    return byModule;
  }, [launchers]);
  const [url, setUrl] = useState<string>();
  const [publishing, setPublishing] = useState<Offer>();
  const [repoName, setRepoName] = useState('');
  const [repoVisibility, setRepoVisibility] = useState('private');
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [batchUpdating, setBatchUpdating] = useState(false);
  const [batchReview, setBatchReview] = useState<Offer[] | undefined>();
  const [batchResult, setBatchResult] = useState<string[]>([]);
  const [checkFailures, setCheckFailures] = useState<string[]>([]);
  const catalog = useModuleQuery<{ items: Offer[] }>('catalog', { library, baseOnly: true }, {
    refetchOnWindowFocus: 'always', refetchOnMount: 'always',
  });
  const statuses = useModuleQuery<{ items: Offer[] }>('catalog', { library }, {
    enabled: Boolean(catalog.data), refetchOnWindowFocus: 'always', refetchOnMount: 'always',
  });
  const { refetch: refetchCatalog } = catalog;
  const { refetch: refetchStatuses } = statuses;
  const refreshCatalog = useCallback(async () => {
    await refetchCatalog();
    await refetchStatuses();
  }, [refetchCatalog, refetchStatuses]);
  const install = useModuleMutation('install', { onSettled: refreshCatalog });
  const gitPreview = useModuleMutation<Release>('preview-github');
  const gitInstall = useModuleMutation<{ item: Offer }>('install-github', { onSettled: refreshCatalog });
  const publishPreview = useModuleMutation<Publication>('preview-publish');
  const publish = useModuleMutation<{ url: string }>('publish', { onSettled: refreshCatalog });
  const identity = (item: Offer) => ({ name: item.name, moduleId: item.removableModuleId, activeHash: item.activeHash });
  const startPublish = (item: Offer) => {
    setPublishing(item);
    setRepoName(`chrona-module-${item.name}`);
    setRepoVisibility('private');
    publish.reset();
    publishPreview.reset();
    publishPreview.mutate(identity(item));
  };
  const publicationPreview = publishPreview.data;
  const pushTitle = t('Push to GitHub', '推送到 GitHub');
  const publishTitle = t('Publish to GitHub', '上传到 GitHub');
  const publicationTitle = publishing?.update === 'ahead' ? pushTitle : publishTitle;
  const publicationAction = (item: Offer) => item.source === 'local' ? publishTitle
    : item.update === 'ahead' && (item.source === 'github-private' || item.source === 'github-public' || item.source === 'github') ? pushTitle : undefined;
  const sourceLabels: Record<string, string> = { github: 'GitHub', official: t('Official', '官方'), 'github-private': t('GitHub · Private', 'GitHub · 私有'),
    'github-public': t('GitHub · Public', 'GitHub · 公开'), 'github-auth': t('GitHub · Access required', 'GitHub · 需授权'),
    remote: t('Custom remote', '自定义远程'), local: t('Local only', '仅本地') };
  const uninstall = useModuleMutation('uninstall', { onSettled: refreshCatalog });
  const update = useModuleMutation<{ item: Offer }>('update', { onSettled: refreshCatalog });
  const notes = useModuleQuery<UpdateNotes>('update-notes', review?.target, { enabled: Boolean(review && !review.archive), retry: false });
  const comparison = useModuleMutation<{ files: Comparison[] }>('compare');
  const exported = useModuleMutation<{ path: string }>('export');
  const source = useModuleMutation<Workspace>('workspace');

  const checkUpdates = async (reviewAll = false) => {
    setCheckingUpdates(true);
    setCheckFailures([]);
    setBatchResult([]);
    try {
      const { data } = await catalog.refetch({ throwOnError: true });
      const installed = data?.items.filter(item => item.activeHash) ?? [];
      const failures = new Set<string>();
      const pending = installed.values();
      await Promise.all(Array.from({ length: Math.min(8, installed.length) }, async () => {
        for (const item of pending) {
          try { await host.call('check-update', { name: item.name }); }
          catch { failures.add(item.name); }
        }
      }));
      setCheckFailures([...failures]);
      await refetchCatalog({ throwOnError: true });
      const result = await refetchStatuses({ throwOnError: true });
      if (!reviewAll || !result.data) return;
      const checked = result.data.items.filter(item => item.activeHash && !failures.has(item.name) &&
        installed.some(app => app.name === item.name && app.activeHash === item.activeHash && app.installed?.id === item.installed?.id));
      setBatchReview(checked.filter(item => !['current', 'updated'].includes(item.update ?? '')));
    } catch (error) {
      setBatchResult([t('Update check failed. No requests sent.', '检查失败，未提交更新。'), String(error)]);
    } finally { setCheckingUpdates(false); }
  };

  const candidates = (batchReview ?? []).flatMap(item => item.update === 'available' && item.status === 'installed' &&
    !item.approvalId && !item.missing.length && item.removableModuleId && item.latestCommit && item.activeHash && item.updateBlocked !== true
    ? [{ name: item.name, moduleId: item.removableModuleId, activeHash: item.activeHash, commit: item.latestCommit, version: item.version, source: item.source, retryReceiptId: item.retryUpdateReceiptId, order: item.updateOrder ?? 0 }] : [])
    .sort((a, b) => a.order - b.order);
  const submitBatchUpdates = async () => {
    setBatchReview(undefined);
    setBatchUpdating(true);
    const results: string[] = [];
    try {
      for (const { name, moduleId, activeHash, commit, retryReceiptId } of candidates) {
        setBatchResult([...results, t(`Requesting ${name}…`, `正在申请更新 ${name}…`)]);
        try {
          const { item } = await host.call<{ item: Offer }>('update', { name, moduleId, activeHash, commit, retryReceiptId });
          const receipt = item.submission;
          const unknown = item.name !== name || receipt?.commit !== commit || item.update === 'unconfirmed' ||
            !(item.approvalId || item.status === 'checking' || ['active', 'approved', 'failed', 'rejected'].includes(receipt.state));
          const state = unknown ? status.unconfirmed : item.approvalId ? status.pending_approval
            : item.status === 'checking' ? status.checking : receipt.state === 'active' ? updateLabels.updated
            : receipt.state === 'approved' ? t('Approved', '已批准') : item.updateError || receipt.error || updateLabels.submission_failed;
          results.push(name + ' · ' + state);
          if (unknown) break;
        } catch (error) {
          results.push(name + ' · ' + t('Check the receipt before retrying', '请先核对回执再重试') + ' · ' + String(error));
          break;
        }
      }
      if (results.length < candidates.length) results.push(t('Not requested', '尚未提交') + ' · ' + candidates.slice(results.length).map(item => item.name).join(', '));
      setBatchResult(results);
    } finally {
      setBatchUpdating(false);
      await refreshCatalog();
    }
  };

  const reviewUpdate = (item: Offer, title: string) => {
    if (item.removableModuleId && item.activeHash && item.latestCommit) {
      setReview({ title, archive: item.sha256 ? item : undefined, retryReceiptId: item.retryUpdateReceiptId, target: { name: item.name, moduleId: item.removableModuleId, activeHash: item.activeHash, commit: item.latestCommit } });
    }
  };

  const requestUninstall = async (moduleId: string, title: string) => {
    if (!await confirm({
      title: t(`Uninstall ${title}?`, `卸载 ${title}？`),
      message: t('The app will stop. Its data will be kept for reinstallation.', '应用将停止运行，数据会保留，重新安装后可继续使用。'),
      action: t('Uninstall', '卸载'),
    })) return;
    uninstall.mutate({ moduleId });
  };

  const shouldPoll = statuses.data?.items.some(item => item.status === 'checking') ?? false;
  useEffect(() => {
    if (!shouldPoll) return;
    const timer = window.setInterval(() => void refreshCatalog(), 2_000);
    return () => window.clearInterval(timer);
  }, [shouldPoll, refreshCatalog]);

  const allItems = useMemo(() => {
    const byName = new Map(statuses.data?.items.map(item => [item.name, item]));
    return (catalog.data?.items ?? []).map(item => {
      const details = library && statuses.isError ? undefined : byName.get(item.name);
      if (details && details.installed?.id === item.installed?.id && details.installed?.hash === item.installed?.hash && details.activeHash === item.activeHash && details.removableModuleId === item.removableModuleId &&
        details.runtimeStatus === item.runtimeStatus && (library && !item.commit || details.commit === item.commit)) return details;
      if (!statuses.isError) return item;
      return item.activeHash ? { ...item, update: 'unconfirmed' } as const : { ...item, status: 'unconfirmed' } as const;
    });
  }, [catalog.data, library, statuses.data, statuses.isError]);
  const canOpenWorkspace = (item: Offer) => !item.sha256 && (!library || statuses.data?.items.includes(item));
  const gitResult = gitInstall.data && (allItems.find(item => item.name === gitInstall.data!.item.name) ?? gitInstall.data.item);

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
  const hasFilters = Boolean(term) || selectedCategory !== 'all' || statusFilter !== 'all' || pageFilter !== 'all';
  const resetFilters = () => { setSearch(''); setSelectedCategory('all'); setStatusFilter('all'); setPageFilter('all'); };
  const items = allItems.filter(item => {
    const launcher = library ? launchersByModule.get(item.name) : undefined;
    if (library && pageFilter !== 'all' && (pageFilter === 'pages') !== launchersByModule.has(item.name)) return false;
    if (selectedCategory !== 'all' && item.category !== selectedCategory) return false;
    if (statusFilter === 'installed' && item.status !== 'installed' && item.status !== 'inactive') return false;
    if (statusFilter === 'available' && item.status !== 'available') return false;
    if (statusFilter === 'updates' && item.update !== 'available') return false;
    if (!term) return true;
    return [launcher?.title, launcher?.description, item.removableModuleId, item.title, item.titleZh, item.name, item.description, item.descriptionEn, item.category, item.categoryZh]
      .some(text => text?.toLocaleLowerCase().includes(term));
  });

  const status = {
    unavailable: t('Unavailable for installation', '暂不可安装'),
    checking: t('Checking release', '正在检查发行材料'),
    pending_approval: t('Awaiting approval', '等待审批'),
    installed: t('Installed', '已安装'),
    inactive: t('Installed · inactive', '已安装 · 未启用'),
    rejected: t('Installation declined or failed', '安装被拒绝或检查失败'),
    unconfirmed: t('Status needs verification', '状态待核对'),
  };

  const updateLabels = {
    unchecked: t('Updates unchecked', '尚未检查更新'),
    current: t('Up to date', '已是最新版本'),
    available: t('Update available', '有可用更新'),
    ahead: t('Local version ahead', '本地版本领先'),
    local: t('Local changes', '本地有改动'),
    modified: t('Official update · Local changes', '有官方更新 · 本地有改动'),
    unknown: t('No matching official release', '未匹配官方版本'),
    unavailable: t('Update unavailable', '暂不可更新'),
    check_failed: t('Check failed', '检查更新失败'),
    submission_failed: t('Update submission failed', '更新提交失败'),
    validation_failed: t('Build or validation failed', '构建或检查失败'),
    activation_failed: t('Activation failed', '激活失败'),
    not_approved: t('Update not approved', '更新审批未通过'),
    updated: t('Updated', '已更新'),
    unconfirmed: status.unconfirmed,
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
  const installFromGit = !library && <Button size="sm" variant="outline" onClick={() => { setUrl(''); gitPreview.reset(); gitInstall.reset(); }}>
    {t('Install from Git URL', '从 Git URL 安装')}
  </Button>;

  const updateAction = <Stack row>
    {installedCount > 0 && <Button size="sm" variant="primary" onClick={() => void checkUpdates(true)} loading={batchUpdating} disabled={catalog.isFetching || checkingUpdates || batchUpdating || update.isPending}>
      {!checkingUpdates && !batchUpdating && <ArrowUpCircle size={14} aria-hidden="true" />}
      {t('Update all', '一键更新')}
    </Button>}
    <Button size="sm" variant="outline" onClick={refresh} loading={checkingUpdates} disabled={catalog.isFetching || checkingUpdates || batchUpdating}>
      {!checkingUpdates && <RefreshCw size={14} aria-hidden="true" />}
      {t('Check updates', '检查更新')}
    </Button>
  </Stack>;
  const categoryFilters = allItems.length > 0 && <div className="store-category-bar" role="group" aria-label={t('Categories', '应用分类')}>
    {categories.map(cat => <Button variant="ghost"
      key={cat.value}
      type="button"
      className="store-category-pill"
      aria-pressed={selectedCategory === cat.value}
      onClick={() => setSelectedCategory(cat.value)}
    >
      <span>{cat.label}</span>
      <span className="store-category-count">{cat.count}</span>
    </Button>)}
  </div>;
  const filters = <FilterBar
    searchValue={search}
    onSearchChange={setSearch}
    searchLabel={t('Search apps', '搜索应用')}
    searchPlaceholder={library ? t('Name, module ID, or description', '名称、模块 ID 或简介') : t('Name, category, or description', '名称、分类或简介')}
    onReset={hasFilters ? resetFilters : undefined}
    meta={catalog.data ? t(`${items.length} of ${allItems.length} apps`, `显示 ${items.length} / ${allItems.length} 个应用`) : undefined}
  >
    {library && <Select label={t('App type', '应用类型')} value={pageFilter} onChange={setPageFilter} options={[
      { value: 'all', label: t('All app types', '全部类型') }, { value: 'pages', label: t('With pages', '带页面应用') },
      { value: 'background', label: t('Background and providers', '后台与提供方') },
    ]} />}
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
      <div className="store-embedded-actions">{headerBadge}{installFromGit}{updateAction}</div>
      {categoryFilters}
      {filters}
    </header> : <PageHeader
      level={1}
      title={t('App Store', '应用商店')}
      description={t('Browse Chrona apps, install releases, and keep them up to date.', '浏览 Chrona 应用目录，安装发行版本并检查更新。')}
      badge={headerBadge}
      actions={<>{installFromGit}{updateAction}</>}
      tabs={categoryFilters}
      filters={filters}
    />}

    {!library && <KernelUpdate />}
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

    {host.props.statusUnavailable === true && <StatusBanner tone="warning" title={t('Could not load app status', '状态读取失败')} />}
    {catalog.isError && <StatusBanner tone="danger" title={t('The app catalog is unavailable.', '无法读取应用目录。')} />}
    {checkingUpdates && <StatusBanner tone="info" title={t('Checking for updates…', '正在检查更新…')} />}
    {checkFailures.length > 0 && <StatusBanner tone="warning" title={t('Some update checks failed.', '部分应用检查更新失败。')}>{checkFailures.join(', ')}</StatusBanner>}
    {batchResult.length > 0 && <StatusBanner tone="info" title={t('Update requests', '更新申请')}>
      {batchResult.map((line, i) => <div className="notification-body" key={i}>{line}</div>)}
    </StatusBanner>}
    {update.error && <StatusBanner tone="danger" title={t('Could not request the update.', '无法申请更新。')}>{update.error.message}</StatusBanner>}
    {install.error && <StatusBanner tone="danger" title={t('Could not complete the installation request.', '未能完成安装请求。')}>{install.error.message}</StatusBanner>}
    {uninstall.error && <StatusBanner tone="danger" title={t('Could not complete the uninstall request.', '未能完成卸载请求。')}>{uninstall.error.message}</StatusBanner>}

    {catalog.data && (items.length ? <div className={library ? 'store-library' : 'store-catalog'}><PageGrid columns="equal">{items.map(item => {
      const launcher = library ? launchersByModule.get(item.name) : undefined;
      const busy = (install.isPending && install.variables?.name === item.name) || (update.isPending && update.variables?.name === item.name);
      const description = launcher?.description ?? (zh ? item.description : item.descriptionEn ?? item.description);
      const title = launcher?.title ?? (zh ? item.titleZh ?? item.title : item.title);
      const category = zh ? item.categoryZh ?? item.category : item.category;
      const removableModuleId = item.removableModuleId;
      const snapshot = snapshots?.find(row => row.name === item.name && row.id === item.installed?.id && row.hash === item.installed?.hash);
      const approvalId = item.approvalId;
      const publishAction = library && !item.sha256 ? publicationAction(item) : undefined;
      const menu: React.ComponentProps<typeof RowActionMenu>['items'] = [];
      if (removableModuleId) {
        if (library) {
          menu.push(
            { label: t('Manage app', '管理应用'), href: `/modules/${encodeURIComponent(removableModuleId)}` },
            ...(item.name === 'store' || !canOpenWorkspace(item) ? [] : [{ label: t('Open Git workspace', '打开 Git 工作区'), onClick: () => { setDetails(item.name); source.mutate(identity(item)); } }]),
            { label: t('Export installed version', '导出当前版本'), onClick: () => { setDetails(item.name); exported.mutate(identity(item)); } },
          );
          if (launcher && publishAction) menu.push({ label: publishAction, onClick: () => startPublish(item) });
        }
        menu.push({ label: t('Uninstall', '卸载'), danger: true, disabled: uninstall.isPending || catalog.isError, onClick: () => void requestUninstall(removableModuleId, title) });
      }
      const badge = busy ? <Badge variant="info">{t('Submitting…', '正在提交…')}</Badge>
        : item.queue ? <Badge variant={item.queue === 'failed' || item.queue === 'blocked' ? 'danger' : 'info'}>{({
          queued: t('Queued', '已排队'), waiting: t('Waiting for dependencies', '等待依赖'), failed: t('Submission failed', '提交失败'), blocked: t('Dependency unavailable', '依赖不可用'),
        })[item.queue]}</Badge>
        : approvalId ? <Badge variant="warning">{status.pending_approval}</Badge>
          : item.retryUpdateReceiptId ? <Badge variant="danger">{updateLabels.activation_failed}</Badge>
          : failedValidation(item) ? <Badge variant="danger">{updateLabels.validation_failed}</Badge>
          : item.update && item.update !== 'unchecked' && item.status === 'installed'
            ? <Badge variant={item.update === 'current' || item.update === 'updated' ? 'success' : 'warning'}>{updateLabels[item.update]}</Badge>
            : item.status !== 'available'
              ? <Badge variant={item.status === 'installed' ? 'success' : item.status === 'rejected' ? 'danger' : 'neutral'}>{status[item.status]}</Badge>
              : item.missing.length ? <Badge variant="warning">{t('Requires other apps', '缺少依赖')}</Badge> : undefined;

      const openApp = launcher && <Button size="xs" variant="primary" nativeButton={false} render={<a href={`/p/${encodeURIComponent(launcher.module)}/${encodeURIComponent(launcher.id)}`} />}>
        {t('Open', '打开')}
      </Button>;
      const primaryAction = approvalId
        ? <a className="ui-button" data-size="xs" data-variant="primary" href={`/?approval=${encodeURIComponent(approvalId)}`}>
          {t('Review approval', '查看审批')}
        </a>
        : item.update === 'available' && item.status !== 'checking'
          ? <Button size="xs" variant="primary" disabled={update.isPending || batchUpdating || checkingUpdates || catalog.isError || item.missing.length > 0}
            aria-label={t(`Update ${title}`, `更新 ${title}`)} aria-haspopup="dialog" onClick={() => reviewUpdate(item, title)}>
            <ArrowUpCircle size={13} aria-hidden="true" />
            {t('Update', '更新')}
          </Button>
          : item.update === 'unconfirmed' || (item.status === 'unconfirmed' && !item.activeHash)
            ? <Button size="xs" variant="outline" loading={statuses.isFetching} onClick={() => void refreshCatalog()}>
              {t('Verify status', '核对状态')}
            </Button>
          : (item.status === 'available' || item.retryReceiptId) && statuses.data?.items.includes(item)
            ? <Button size="xs" variant="secondary" className="store-install-btn" loading={busy}
              disabled={install.isPending || item.queue === 'queued' || item.queue === 'waiting' || item.missing.length > 0 || catalog.isError}
              aria-label={item.retryReceiptId ? t(`Retry installation of ${title}`, `重新安装 ${title}`) : t(`Install ${title}`, `安装 ${title}`)}
              onClick={() => install.mutate({ name: item.name, commit: item.commit, retryReceiptId: item.retryReceiptId })}>
              {!busy && <Download size={13} aria-hidden="true" />}
              {item.retryReceiptId ? t('Retry installation', '重新安装') : t('Install', '安装')}
            </Button>
            : !launcher && removableModuleId && publishAction ? <Button size="xs" variant="primary" onClick={() => startPublish(item)}>{publishAction}</Button>
              : undefined;

      return <StoreCard
        key={item.name}
        idPrefix={idPrefix}
        item={launcher ? { ...item, icon: launcher.icon ?? item.icon } : item}
        title={title}
        category={library ? [title !== item.name && item.name, category, !launchersByModule.has(item.name) && t('No app page', '无独立页面')].filter(Boolean).join(' · ') : category}
        description={description}
        badge={<>{item.version ? <Badge variant="neutral">{item.version}</Badge> : library && <Badge variant="neutral">{item.source ? sourceLabels[item.source] : t('Source unchecked', '尚未检查来源')}</Badge>}
          {snapshot ? <a href={`/modules/${encodeURIComponent(snapshot.id)}?tab=tools`}>
            <Badge variant={snapshot.problem ? 'warning' : 'neutral'}>{snapshot.label}</Badge>
          </a> : library && item.runtimeStatus === 'paused' && <Badge variant="neutral">{t('Paused', '已暂停')}</Badge>}{badge}</>}
        action={primaryAction && openApp ? <>{primaryAction}{openApp}</> : primaryAction || openApp}
        onDetails={() => setDetails(item.name)}
        menu={menu}
        approvalId={approvalId}
        t={t}
      />;
    })}</PageGrid></div> : <StatusBanner title={hasFilters ? t('No matching apps.', '没有匹配的应用。') : library ? t('No installed apps.', '暂无已安装应用。') : t('No apps in this catalog.', '应用目录为空。')}
      action={hasFilters ? <Button size="xs" variant="outline" onClick={resetFilters}>{t('Reset filters', '重置筛选')}</Button> : undefined} />)}

    {url !== undefined && <Dialog open title={t('Install from Git URL', '从 Git URL 安装')} closeLabel={t('Cancel', '取消')} onClose={() => setUrl(undefined)}>
      <form onSubmit={event => { event.preventDefault(); gitInstall.reset(); gitPreview.mutate({ url }); }}>
        <Stack>
          <Input label={t('GitHub repository URL', 'GitHub 仓库地址')} type="url" autoFocus required value={url} onChange={event => { setUrl(event.target.value); gitPreview.reset(); }} />
          <Button type="submit" loading={gitPreview.isPending}>{t('Preview commit', '预览提交')}</Button>
          {gitPreview.error && <StatusBanner tone="danger" title={gitPreview.error.message} />}
          {gitPreview.data && <><CodeBlock code={`${gitPreview.data.name}\n${gitPreview.data.branch}\n${gitPreview.data.commit}`} />
            <Button type="button" loading={gitInstall.isPending} disabled={Boolean(gitInstall.data)} onClick={() => gitInstall.mutate({ url, commit: gitPreview.data!.commit })}>{t('Request installation', '申请安装')}</Button></>}
          {gitInstall.error && <StatusBanner tone="danger" title={gitInstall.error.message} />}
          {gitResult?.approvalId && <a href={`/?approval=${encodeURIComponent(gitResult.approvalId)}`}>{t('Review approval', '查看审批')}</a>}
          {gitResult && gitResult.status !== 'available' && <StatusBanner tone={gitResult.status === 'installed' ? 'success' : gitResult.status === 'rejected' ? 'danger' : 'info'} title={status[gitResult.status]}>{gitResult.submission?.error}</StatusBanner>}
        </Stack>
      </form>
    </Dialog>}
    {publishing && <Dialog open title={publicationTitle} closeLabel={t('Cancel', '取消')} onClose={() => setPublishing(undefined)}>
      <form onSubmit={event => {
        event.preventDefault();
        if (!publicationPreview) return;
        const target = publicationPreview.upstream
          ? { ...publicationPreview.upstream, before: publicationPreview.before }
          : { repositoryName: repoName, private: repoVisibility === 'private' };
        publish.mutate({ ...identity(publishing), commit: publicationPreview.commit, ...target });
      }}>
        <Stack>
          {publishing.update !== 'ahead' && <>
            <Input label={t('Repository name', '仓库名称')} required value={repoName} onChange={event => setRepoName(event.target.value)} autoFocus />
            <Select label={t('Visibility', '可见性')} value={repoVisibility} onChange={setRepoVisibility} options={[
              { value: 'private', label: t('Private', '私有') }, { value: 'public', label: t('Public', '公开') },
            ]} />
          </>}
          {publicationPreview?.upstream ? <CodeBlock code={`${publicationPreview.upstream.url}\n${publicationPreview.upstream.branch}\n${publicationPreview.before} → ${publicationPreview.commit}`} />
            : <StatusBanner tone={repoVisibility === 'public' ? 'warning' : 'info'} title={repoVisibility === 'public'
              ? t('Anyone will be able to read the source and its commit history.', '任何人都可以读取源码和提交历史。')
              : t('The repository will include the approved Git commit and its history.', '仓库将包含已批准的 Git 提交及其历史。')} />}
          {publicationPreview && <CodeBlock code={[publicationPreview.commit, ...publicationPreview.files].join('\n')} />}
          {(publishPreview.error || publish.error) && <StatusBanner tone="danger" title={(publishPreview.error ?? publish.error)?.message} />}
          {publish.data ? <a href={publish.data.url} target="_blank" rel="noreferrer">{t('Open GitHub repository', '打开 GitHub 仓库')}</a>
            : <Button type="submit" disabled={!publicationPreview} loading={publish.isPending}>{publicationPreview?.upstream ? pushTitle
              : repoVisibility === 'public' ? t('Publish publicly', '确认公开发布') : t('Create private repository and publish', '创建私有仓库并发布')}</Button>}
        </Stack>
      </form>
    </Dialog>}
    {activeDetailsItem && (() => {
      const item = activeDetailsItem;
      const launcher = library ? launchersByModule.get(item.name) : undefined;
      const title = launcher?.title ?? (zh ? item.titleZh ?? item.title : item.title);
      const category = zh ? item.categoryZh ?? item.category : item.category;
      const description = launcher?.description ?? (zh ? item.description : item.descriptionEn ?? item.description);
      const otherPages = library ? launchers.filter(page => page.module === item.name && page.id !== launcher?.id) : [];
      const upstreamCommitLabel = item.source === 'official' ? t('Official commit', '官方提交') : t('Upstream commit', '远程提交');
      const requirement = zh ? item.requirements : item.requirementsEn ?? item.requirements;
      const removableModuleId = item.removableModuleId;
      const identity = { name: item.name, moduleId: removableModuleId, activeHash: item.activeHash };
      const updateArgs = { ...identity, commit: item.latestCommit };
      const needsReview = item.update === 'local' || item.update === 'modified' || item.update === 'unknown';
      const compared = comparison.variables?.name === item.name && comparison.variables?.activeHash === item.activeHash && comparison.variables?.commit === item.latestCommit;
      const showWorkspace = canOpenWorkspace(item);
      const viewedSource = showWorkspace && source.variables?.moduleId === removableModuleId && source.variables?.activeHash === item.activeHash;
      const currentWorkspace = showWorkspace ? (viewedSource ? source.data : undefined) ?? item.workspace : undefined;
      const commitLink = item.latestCommit && item.officialUrl?.startsWith('https://github.com/')
        ? `${item.officialUrl.replace(/\.git$/, '')}/commit/${item.latestCommit}` : undefined;
      const detailBadge = item.update && item.update !== 'unchecked' && item.status === 'installed'
        ? <Badge variant={item.update === 'current' || item.update === 'updated' ? 'success' : 'warning'}>{updateLabels[item.update]}</Badge>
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

          {item.sha256 && <SectionPanel title={`${item.source} · ${item.version}`}>
            <CodeBlock code={`SHA-256 ${item.sha256}`} />
          </SectionPanel>}
          {otherPages.length > 0 && <SectionPanel title={t('Other app pages', '其他应用页面')}>
            <List>{otherPages.map(page => <li key={page.id}><a href={`/p/${encodeURIComponent(page.module)}/${encodeURIComponent(page.id)}`}>{page.title}</a></li>)}</List>
          </SectionPanel>}
          {item.activeHash && <Stack>
            <div className="store-detail-kv">
              <div className="store-detail-kv-row">
                <span className="store-detail-kv-label">{t('Version status', '版本状态')}</span>
                <span className="store-detail-kv-value">{item.update && item.update !== 'unchecked' ? updateLabels[item.update] : item.status === 'inactive' ? status.inactive : status.installed}</span>
              </div>
              <div className="store-detail-kv-row">
                <span className="store-detail-kv-label">{currentWorkspace ? t('Installed source commit', '已安装源码提交') : t('Installed version hash', '已安装版本哈希')}</span>
                <code className="store-detail-kv-value">{(currentWorkspace?.sourceCommit ?? item.activeHash).slice(0, 12)}</code>
              </div>
              {!item.sha256 && item.latestCommit && <div className="store-detail-kv-row">
                <span className="store-detail-kv-label">{upstreamCommitLabel}</span>
                <span className="store-detail-kv-value">
                  {commitLink
                    ? <a href={commitLink} target="_blank" rel="noreferrer">{item.latestCommit.slice(0, 12)}</a>
                    : <code>{item.latestCommit.slice(0, 12)}</code>}
                </span>
              </div>}
            </div>
            {(item.retryUpdateReceiptId || item.update === 'activation_failed') && <StatusBanner tone="danger" title={t(
              'The update was approved but activation failed. The current version is still active. Check for updates and request a new approval.',
              '审批已通过，但新版本激活失败。当前版本仍在运行，请检查更新后重新申请审批。')} />}
            {!item.retryUpdateReceiptId && failedValidation(item) && <StatusBanner tone="danger" title={t(
              'The update failed before approval. No approval was created. The current version is still active. Check for updates after a fix is published.',
              '更新在审批前构建或检查失败，未生成审批。当前版本仍在运行，请在修复发布后重新检查更新。')} />}
            {item.update === 'not_approved' && <StatusBanner tone="warning" title={t(
              'The approval was declined or expired. The current version is still active.',
              '审批被拒绝或已过期，当前版本仍在运行。')} />}
            {item.update === 'submission_failed' && <StatusBanner tone="danger" title={t(
              'The update could not be submitted. The current version is still active. See the submission receipt below.',
              '更新提交失败，当前版本仍在运行。请查看下方提交回执。')} />}
            {item.name === 'store' && <StatusBanner tone="warning" title={t('Store approval required', '商店操作仍需审批')}>
              {t('The management entry has not been verified for approval-free installation. Keep local changes separate from the official version.', '当前管理入口尚未通过免审验证。请将本地改动与官方版本分开保留。')}
            </StatusBanner>}
            {item.updateError && <StatusBanner tone="warning" title={item.updateError} />}
            {needsReview && <StatusBanner tone="warning" title={t('The current version stays active while you review or merge changes.', '核对或合并改动期间，当前版本继续运行。')} />}
            <div className="store-detail-actions">
              {!item.sha256 && item.latestCommit && <Button size="xs" variant="outline" disabled={comparison.isPending || checkingUpdates} onClick={() => comparison.mutate(updateArgs)}>{t('Compare changes', '查看差异')}</Button>}
              {showWorkspace && <Button size="xs" variant="outline" disabled={source.isPending || checkingUpdates} onClick={async () => {
                if (item.name === 'store' && !await confirm({ title: t('Open Store source?', '打开商店源码？'),
                  message: t('Local edits prevent official verification. Back up your work before restoring the official version.', '本地修改会影响官方验证。恢复官方版本前请先备份改动。'),
                  action: t('Open workspace', '打开工作区'), danger: true })) return;
                source.mutate(identity);
              }}>{item.name === 'store' ? t('Advanced: Store source', '高级：商店源码') : t('Open Git workspace', '打开 Git 工作区')}</Button>}
              <Button size="xs" variant="outline" disabled={exported.isPending} onClick={() => exported.mutate(identity)}>{t('Export installed version', '导出当前版本')}</Button>
              <a className="ui-button" data-size="xs" data-variant="ghost" href={`/modules/${encodeURIComponent(removableModuleId ?? '')}`}>
                {t('Manage app', '管理应用')}
                <ExternalLink size={12} aria-hidden="true" />
              </a>
            </div>
            {viewedSource && source.error && <StatusBanner tone="danger" title={source.error.message} />}
            {viewedSource && currentWorkspace && <SectionPanel title={t('Git workspace on the Chrona host', 'Chrona 主机上的 Git 工作区')}>
              <CodeBlock code={`${currentWorkspace.repository}\n${t('Installed commit', '已安装提交')} ${currentWorkspace.sourceCommit}${item.latestCommit ? `\n${upstreamCommitLabel} ${item.latestCommit}` : ''}`} />
              {currentWorkspace.origin && <p>{currentWorkspace.origin === 'host'
                ? t('Upstream verified by the Chrona host', '上游由 Chrona 主机核验')
                : currentWorkspace.origin === 'configured'
                  ? t('Configured Git remote', '已配置的 Git 远程')
                  : t('Upstream verified by the Store installation', '上游由商店安装记录核验')} · {currentWorkspace.upstream.branch} · <a href={currentWorkspace.upstream.url}>{t('Upstream repository', '上游仓库')}</a></p>}
              {currentWorkspace.upstreamConfigured === false && <StatusBanner tone="warning" title={t('The existing upstream remote differs from the verified source. Its settings were preserved.', '已有 upstream 与已核验来源不同，原远程配置已保留。')} />}
              {item.latestCommit && needsReview && <p>{t('Share this Git workspace and both commit IDs with your Agent. Ask it to check git status and git log, preserve local changes, and merge the selected upstream commit. When the merge is ready, submit its full commit ID with author.submit if Author is available.',
                '可把此 Git 工作区和两个提交 ID 发给 Agent。请它先检查 git status 和 git log，保留本地改动，再合并选定的远程提交。合并完成并核对后，如已启用 Author，可用 author.submit 提交完整 commit ID。')}</p>}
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
            {item.approvalId && item.submission.state==='pending_approval' && item.submission.reviewReason && <StatusBanner tone="warning" title={t('Why approval is required', '需要审批的原因')}>{item.submission.reviewReason}</StatusBanner>}
            {item.submission.state === 'approved' && <Badge variant="success">{t('Approved', '已批准')}</Badge>}
            {item.submission.error && <StatusBanner tone="warning" title={item.submission.error} />}
            {['unknown', 'unconfirmed'].includes(item.submission.state) && <StatusBanner tone="warning" title={status.unconfirmed} />}
            <CodeBlock code={`${item.sha256 ? t('Package', '软件包') : t('Commit', '提交')} ${item.submission.commit}\n${t('Admission', '准入')} ${item.submission.admissionId}\n${t('Request key', '请求键')} ${item.submission.requestKey}${item.submission.receiptId ? `\n${t('Receipt', '回执')} ${item.submission.receiptId}` : ''}`} />
          </SectionPanel>}

          {item.status === 'unavailable' && item.unavailable && <StatusBanner tone="neutral" title={t(item.unavailableEn ?? item.unavailable, item.unavailable)} />}
          {requirement && <StatusBanner tone="info" title={requirement} />}
          {item.missing.length > 0 && <StatusBanner tone="warning" title={`${t('Required active apps', '需要启用的应用')} · ${item.missing.join(', ')}`} />}
        </Stack>
      </Dialog>;
    })()}

    <AlertDialog open={Boolean(batchReview)} title={t('Update all apps?', '一键更新应用？')}
      message={t('Includes eligible apps across filters, not the kernel. This shared page cannot verify a direct owner action. Each update still requires approval.', '包含其他筛选范围内的应用，不含内核。当前共享页面无法单独核验用户操作，每项更新仍需审批。')}
      onClose={() => setBatchReview(undefined)} initialFocus={cancelUpdate}>
      {batchReview && <Stack>
        <SectionPanel title={t(`Ready to request (${candidates.length})`, `可申请更新（${candidates.length}）`)}>
          <List empty={t('No eligible updates.', '暂无可申请的更新。')}>
            {candidates.map(item => <div key={item.name}>{item.name} · <code>{item.version ? `${item.source} · ${item.version}` : item.commit.slice(0, 12)}</code></div>)}
          </List>
        </SectionPanel>
        {batchReview.length > candidates.length && <strong>{t('Skipped', '本轮跳过')}</strong>}
        {batchReview.filter(item => !candidates.some(target => target.name === item.name)).map(item => {
          const reason = item.approvalId ? [status.pending_approval,item.submission?.reviewReason].filter(Boolean).join(' · ') : item.updateBlocked ? item.updateError || t('No verified update order', '无法确认更新顺序')
            : item.status === 'checking' ? status.checking : item.missing.length ? t('Missing dependencies', '缺少依赖') + ' · ' + item.missing.join(', ')
            : item.updateError || (item.update && item.update !== 'available' ? updateLabels[item.update] : item.status === 'inactive' ? status.inactive : status.unconfirmed);
          return <div className="notification-body" key={item.name}>{item.name} · {reason}</div>;
        })}
        {checkFailures.length > 0 && <StatusBanner tone="warning" title={t('Check failed', '检查失败')}>{checkFailures.join(', ')}</StatusBanner>}
        <Stack row className="ui-dialog-actions">
          <Button ref={cancelUpdate} variant="outline" onClick={() => setBatchReview(undefined)}>{t('Cancel', '取消')}</Button>
          <Button variant="primary" disabled={!candidates.length || batchUpdating} onClick={() => void submitBatchUpdates()}>{t('Request updates', '批量申请更新')}</Button>
        </Stack>
      </Stack>}
    </AlertDialog>

    <AlertDialog open={Boolean(review)} title={t(`Update ${review?.title ?? ''}?`, `更新 ${review?.title ?? ''}？`)}
      message={t('This shared page cannot verify a direct owner action. After the build, review the update in Approvals before it takes effect.', '当前共享页面无法单独核验用户操作。构建通过后，仍需在审批中心批准更新才能生效。')}
      onClose={() => setReview(undefined)} initialFocus={cancelUpdate}>
      {review && <>
        {review.archive ? <SectionPanel title={`${t('Package source', '软件源')} · ${review.archive.source}`}
          subtitle={`${review.archive.installedVersion} → ${review.archive.version}`}>
          <CodeBlock code={`SHA-256 ${review.archive.sha256}`} />
        </SectionPanel> : <SectionPanel title={t('Update notes', '更新说明')}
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
        </SectionPanel>}
        <Stack row className="ui-dialog-actions">
          <Button ref={cancelUpdate} variant="outline" onClick={() => setReview(undefined)}>{t('Cancel', '取消')}</Button>
          <Button variant="primary" disabled={!review.archive && (notes.isPending || notes.isFetching) || update.isPending} onClick={() => {
            update.mutate({ ...review.target, retryReceiptId: review.retryReceiptId });
            setReview(undefined);
          }}>{t('Request update', '申请更新')}</Button>
        </Stack>
      </>}
    </AlertDialog>
  </PageShell>;
});
