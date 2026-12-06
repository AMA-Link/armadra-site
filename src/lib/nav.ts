import type { Bi, PageId } from './types';
import { S } from '../i18n';

export interface NavItem {
  id: 'home' | 'docs' | 'cloud' | 'changelog';
  href: string;
  /** 单键快捷键，大写显示；scripts/shortcuts.ts 共用 */
  key: string;
  label: Bi;
  icon: 'home' | 'book' | 'cloud' | 'list';
}

/** 导航路由与快捷键表（不引用整份 S，供客户端 shortcuts.ts 轻量化导入） */
export const NAV_ROUTES = [
  { id: 'home', href: '/', key: 'H', icon: 'home' },
  { id: 'docs', href: '/docs/', key: 'C', icon: 'book' },
  { id: 'cloud', href: '/cloud/', key: 'A', icon: 'cloud' },
  { id: 'changelog', href: '/changelog/', key: 'L', icon: 'list' },
] as const;

/** 全站导航的唯一来源：顶栏、文档侧栏、快捷键都从这里取，顺序即显示顺序 */
export const NAV: readonly NavItem[] = /* @__PURE__ */ NAV_ROUTES.map((item) => ({
  ...item,
  label: S.nav[item.id],
}));

export const REPO_URL = 'https://github.com/AMA-Link/Armadra';
export const RELEASES_URL = `${REPO_URL}/releases/latest`;
export const SITE_REPO_URL = 'https://github.com/AMA-Link/armadra-site';

/** 文档文章页归属文档 */
export function navCurrent(page: PageId): PageId {
  return page === 'doc' ? 'docs' : page;
}
