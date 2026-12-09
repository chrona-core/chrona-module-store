import { useEffect, useState } from 'react';
import {
  Badge, Button, FilterBar, ItemRow, PageHeader, PageShell, SectionPanel, StatusBanner,
  defineChronaPage, useLocale, useModuleMutation, useModuleQuery,
} from '@chrona/web-ui';
import type { Offer } from './catalog';

export default defineChronaPage(function AppStore() {
  const zh = useLocale() === 'zh-CN';
  const t = (en: string, cn: string) => zh ? cn : en;
  const [search, setSearch] = useState('');
  const [expanded, setExpanded] = useState<string>();
  const catalog = useModuleQuery<{ items: Offer[] }>('catalog', undefined, {
    refetchOnWindowFocus: 'always', refetchOnMount: 'always',
  });
  const install = useModuleMutation('install', { onSettled: () => catalog.refetch() });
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
  const refresh = () => void catalog.refetch();
  return <PageShell width="standard">
    <PageHeader level={1} title={t('App Store', '应用商店')}
      actions={<Button size="sm" onClick={refresh} disabled={catalog.isFetching}>{t('Refresh', '刷新')}</Button>}
      filters={<FilterBar searchValue={search} onSearchChange={setSearch} searchLabel={t('Search apps', '搜索应用')}
        searchPlaceholder={t('Name, category, or description', '名称、分类或简介')} onReset={term ? () => setSearch('') : undefined} />} />
    {catalog.isPending && <div aria-busy="true">{t('Loading catalog…', '正在读取目录…')}</div>}
    {catalog.isError && <StatusBanner tone="danger" title={t('The official catalog is unavailable.', '无法读取官方应用目录。')} />}
    {install.error && <StatusBanner tone="danger" title={t('Could not complete the installation request.', '未能完成安装请求。')}>{install.error.message}</StatusBanner>}
    {catalog.data && <SectionPanel title={t('Official apps', '官方应用')} count={items.length} flush>
      {items.length ? <ul className="ui-item-list">{items.map(item => {
        const busy = install.isPending && install.variables?.name === item.name;
        const requirement = zh ? item.requirements : item.requirementsEn ?? item.requirements;
        const description = zh ? item.description : item.descriptionEn ?? item.description;
        const title = zh ? item.titleZh ?? item.title : item.title;
        const category = zh ? item.categoryZh ?? item.category : item.category;
        const open = expanded === item.name;
        return <li key={item.name}><ItemRow title={title} subtitle={open ? undefined : description}
          expanded={open} onClick={() => setExpanded(open ? undefined : item.name)}
          meta={category}
          badge={busy ? <Badge>{t('Downloading…', '正在下载…')}</Badge> : item.status !== 'available' ?
            <Badge variant={item.status === 'installed' ? 'success' : item.status === 'rejected' ? 'danger' : 'neutral'}>{status[item.status]}</Badge> :
            item.missing.length ? <Badge variant="warning">{t('Requires other apps', '缺少依赖')}</Badge> : undefined}
          primaryAction={item.approvalId ? <a className="ui-button" data-size="xs" data-variant="primary" href={`/?approval=${encodeURIComponent(item.approvalId)}`}>
            {t('Review approval', '查看审批')}
          </a> : item.status === 'available' ? <Button size="xs" variant="outline" loading={busy}
            disabled={install.isPending || item.missing.length > 0 || catalog.isError}
            aria-label={t(`Install ${title}`, `安装 ${title}`)}
            onClick={() => install.mutate({ name: item.name, commit: item.commit })}>{t('Install', '安装')}</Button> : undefined}>
          <p>{description}</p>
          {item.status === 'unavailable' && item.unavailable && <p>{t(item.unavailableEn ?? item.unavailable, item.unavailable)}</p>}
          {requirement && <p>{requirement}</p>}
          {item.missing.length > 0 && <div>{t('Required active apps', '需要启用的应用')} · {item.missing.join(', ')}</div>}
        </ItemRow></li>;
      })}</ul> : <StatusBanner title={term ? t('No matching apps.', '没有匹配的应用。') : t('No official apps.', '暂无官方应用。')} />}
    </SectionPanel>}
  </PageShell>;
});
