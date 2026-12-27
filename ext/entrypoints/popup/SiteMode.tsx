import React, { useState, useEffect } from 'react';
import browser from 'webextension-polyfill';
import short_uid from 'short-uuid';
import { CopyToClipboard } from 'react-copy-to-clipboard';
import {
  load_data, save_data, normalizeHost, registrableDomain, normalizeSiteId, normalizeDomains,
  deriveSiteKey, encodeShareCode, decodeShareCode, collectSiteData,
  uploadSiteProfile, downloadSiteProfile, revokeSiteProfile, ensureRevoked,
  isSiteExpired, settleSiteSync,
} from '../../utils/functions';
import type { SiteProfile, SiteSyncSetting } from '../../utils/functions';
import { CopyIcon } from './icons';

// 和 App.tsx 一样优先用浏览器语言的文案，缺失时回退到中文。
// 占位符在回退文案里也要替换，否则会原样显示 $1
const t = (key: string, fallback: string, substitutions: string[] = []): string => {
  return browser.i18n.getMessage(key, substitutions)
    || fallback.replace(/\$(\d+)/g, (_match, index: string) => substitutions[Number(index) - 1] ?? '');
};

const DEFAULT_SETTING: SiteSyncSetting = {
  enabled: 1,
  endpoint: 'https://ccc.ft07.com',
  uuid: '',
  interval: 10,
  crypto_type: 'legacy',
  with_storage: 1,
  expire_minutes: 60 * 24 * 365,
};

const DAY_MS = 24 * 60 * 60 * 1000;
const EXPIRE_PRESET_DAYS = [1, 7, 30, 90];

type FormPanel = { kind: 'share' } | { kind: 'manual' } | { kind: 'edit'; profile: SiteProfile };
type Panel = { kind: 'none' } | { kind: 'import' } | FormPanel;

// 把同步结果翻译成给用户看的一句话
function resultMessage(result: any): string {
  switch (result && result.action) {
    case 'done':
      return result.note === 'unchanged' ? t('smStatusUnchanged', '内容没有变化，未重复上传') : t('smStatusDone', '成功');
    case 'not_found':
      return t('smImportNotFound', '服务器上没有找到数据：分享码可能不完整，或者已经被撤销');
    case 'revoked':
      return t('smImportRevoked', '该共享已被撤销');
    case 'expired':
      return t('smExpired', '已到期');
    default:
      return t('failedCheckInfo', '失败，请检查填写的信息是否正确');
  }
}

function statusText(result?: string): string {
  switch (result) {
    case 'done':
      return t('smStatusDone', '成功');
    case 'not_found':
      return t('smStatusNotFound', '未找到');
    case 'revoked':
      return t('smStatusRevoked', '已撤销');
    case 'expired':
      return t('smExpired', '已到期');
    default:
      return t('smStatusError', '失败');
  }
}

// 到期时间下拉框应该选中的选项
function expiryChoiceFor(expires_at?: number): string {
  if (!expires_at) return 'never';
  const days = Math.round((expires_at - Date.now()) / DAY_MS);
  return EXPIRE_PRESET_DAYS.includes(days) ? String(days) : 'custom';
}

// datetime-local 输入框要的本地时间格式：YYYY-MM-DDTHH:mm
function toLocalInput(expires_at: number): string {
  const d = new Date(expires_at);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const formatExpiry = (expires_at?: number) =>
  expires_at ? new Date(expires_at).toLocaleString() : t('smExpiresNever', '永不到期');

const revokedAlert = () => alert(t('smStatusRevokedAlert', '对方已撤销该共享，本浏览器里这个网站的 Cookie 和登录信息已被清除'));

// 到期提示：接收方是本地数据被清掉了，上传方是停止上传了
const expiredAlert = (direction: 'up' | 'down') => alert(direction === 'down'
  ? t('smExpiredAlert', '该共享已到期，本浏览器里这个网站的 Cookie 和登录信息已被清除。对方续期后会自动恢复。')
  : t('smExpiredUploadAlert', '该共享已到期，已停止上传。点「编辑」改成新的到期时间即可续期。'));

const onCopySuccess = () => alert(t('copySuccess', '已复制到剪贴板'));

const Field: React.FC<{ label: string; children: React.ReactNode; hint?: string }> = ({ label, children, hint }) => (
  <div>
    <label className="block text-sm font-medium text-gray-600 mb-1">{label}</label>
    {children}
    {hint && <div className="text-xs text-gray-500 mt-1">{hint}</div>}
  </div>
);

const CopyButton: React.FC<{ text: string; title: string }> = ({ text, title }) => (
  <CopyToClipboard text={text} onCopy={onCopySuccess}>
    <button className="text-gray-400 hover:text-gray-600 ml-1 align-middle" title={title}>
      <CopyIcon className="w-3.5 h-3.5" />
    </button>
  </CopyToClipboard>
);

// 某个网站的分享码；同时给出派生键和密码，用原版插件的人也能接收
const ShareBox: React.FC<{ profile: SiteProfile; onClose: () => void }> = ({ profile, onClose }) => {
  const code = encodeShareCode([{
    h: profile.endpoint,
    u: profile.uuid,
    s: profile.site_id,
    d: profile.domains,
    p: profile.password,
    c: profile.crypto_type,
    n: profile.label,
    e: profile.expires_at,
    o: profile.logout_url,
  }]);
  return (
    <div className="share-box">
      <div className="text-sm font-medium mb-1">{t('smShareCode', '分享码')}</div>
      <textarea readOnly rows={5} className="share-code" value={code} />
      <div className="flex gap-2 mt-2">
        <CopyToClipboard text={code} onCopy={onCopySuccess}>
          <button className="btn btn-primary btn-sm">{t('smCopy', '复制')}</button>
        </CopyToClipboard>
        <button className="btn btn-primary btn-sm" onClick={onClose}>{t('smClose', '关闭')}</button>
      </div>
      <div className="text-xs text-gray-500 mt-2">
        {t('smShareCodeTip', '对方在"按网站模式"里点"导入分享码"并粘贴即可。分享码里含有密码，请通过安全渠道发送。')}
      </div>
      <div className="text-xs text-gray-500 mt-2">
        {t('smLegacyCompat', '用原版插件接收：UUID 填下面的派生键，密码填该网站的密码。')}
      </div>
      <div className="text-xs mt-1 break-all">
        {t('smDerivedKey', '派生键')}: <code>{profile.site_key}</code>
        <CopyButton text={profile.site_key} title={t('smCopy', '复制')} />
      </div>
      <div className="text-xs mt-1 break-all">
        {t('smSitePassword', '该网站的加密密码')}: <code>{profile.password}</code>
        <CopyButton text={profile.password} title={t('smCopy', '复制')} />
      </div>
      <div className="text-xs mt-1 break-all">
        {t('smExpiresAt', '到期：$1', [formatExpiry(profile.expires_at)])}
      </div>
    </div>
  );
};

interface SiteFormProps {
  setting: SiteSyncSetting;
  panel: FormPanel;
  onSubmit: (profile: SiteProfile) => Promise<void>;
  onCancel: () => void;
}

// 新建共享、手动添加接收、编辑已有配置共用一个表单
const SiteForm: React.FC<SiteFormProps> = ({ setting, panel, onSubmit, onCancel }) => {
  const editing = panel.kind === 'edit' ? panel.profile : null;
  const direction: 'up' | 'down' = editing ? editing.direction : panel.kind === 'manual' ? 'down' : 'up';
  // 已在共享的网站：网站标识和密码一改，服务器上的键就变了，旧数据会留在服务器上。
  // 所以编辑时锁住这两项，要换密码走「撤销并换密码」
  const locked = !!editing && direction === 'up';
  // 到期时间和退出登录网址由上传方设置；接收方以服务器返回的为准
  const owns_expiry = direction === 'up';
  const [label, setLabel] = useState(editing?.label || '');
  const [endpoint, setEndpoint] = useState(editing?.endpoint || setting.endpoint);
  const [uuid, setUuid] = useState(editing?.uuid || setting.uuid);
  const [url, setUrl] = useState('');
  const [siteId, setSiteId] = useState(editing?.site_id || '');
  const [domains, setDomains] = useState((editing?.domains || []).join('\n'));
  const [password, setPassword] = useState(editing?.password || '');
  const [withStorage, setWithStorage] = useState(!!(editing ? editing.with_storage : setting.with_storage));
  const [expiryChoice, setExpiryChoice] = useState(expiryChoiceFor(editing?.expires_at));
  const [expiryCustom, setExpiryCustom] = useState(editing?.expires_at ? toLocalInput(editing.expires_at) : '');
  // 用户没动过到期时间时保留原来的绝对时间，免得每次保存都被悄悄往后推
  const [expiryTouched, setExpiryTouched] = useState(false);
  const [logoutUrl, setLogoutUrl] = useState(editing?.logout_url || '');
  const [preview, setPreview] = useState<{ rows: { domain: string; count: number }[]; total: number; hosts: string[] } | null>(null);
  const [busy, setBusy] = useState(false);

  const domain_list = normalizeDomains(domains);
  const site_id_missing = !!siteId.trim() && !domain_list.includes(siteId.trim().toLowerCase());

  const applyUrl = () => {
    if (!url.trim()) return;
    try {
      const id = normalizeSiteId(url);
      setSiteId(id);
      // 域名组还是空的时候才自动填，用户改过的不覆盖
      if (!domains.trim()) setDomains(id);
      setPreview(null);
    } catch (error) {
      alert(t('smInvalidUrl', '网址格式不正确'));
    }
  };

  // 预览和上传走同一个收集函数，看到的就是会带上的
  const doPreview = async () => {
    setBusy(true);
    try {
      const data = await collectSiteData({ domains: domain_list, with_storage: withStorage ? 1 : 0 });
      const counts: { [domain: string]: number } = {};
      for (const group in data.cookie_data) {
        for (const cookie of data.cookie_data[group]) {
          counts[cookie.domain] = (counts[cookie.domain] || 0) + 1;
        }
      }
      const rows = Object.keys(counts).sort().map(domain => ({ domain, count: counts[domain] || 0 }));
      setPreview({ rows, total: data.cookie_count, hosts: Object.keys(data.local_storage_data) });
    } catch (error) {
      console.error(error);
    } finally {
      setBusy(false);
    }
  };

  const submit = async () => {
    let site_id = '';
    try {
      site_id = registrableDomain(normalizeHost(siteId));
    } catch (error) {
      alert(t('smInvalidUrl', '网址格式不正确'));
      return;
    }
    let site_password = password.trim();
    if (!editing && direction === 'up' && !site_password) {
      // 默认用随机密码：原版的密钥只经过一次 MD5，人记住的密码扛不住穷举
      site_password = String(short_uid.generate());
    }
    if (!endpoint.trim() || !uuid.trim() || !site_id || domain_list.length === 0 || !site_password) {
      alert(t('fullMessagePlease', '请填写完整的信息'));
      return;
    }

    // 到期时间：下拉框选几天后，或者自己挑一个具体时间
    let expires_at: number | undefined = editing?.expires_at;
    const site_logout_url = (owns_expiry ? logoutUrl.trim() : editing?.logout_url || '').trim();
    if (owns_expiry) {
      if (!expiryTouched && editing) {
        expires_at = editing.expires_at;
      } else if (expiryChoice !== 'never') {
        const days = Number(expiryChoice);
        if (expiryChoice !== 'custom' && days > 0) {
          expires_at = Date.now() + days * DAY_MS;
        } else {
          expires_at = new Date(expiryCustom).getTime();
          if (!Number.isFinite(expires_at)) {
            alert(t('smExpiresInvalid', '请选择一个具体的到期时间'));
            return;
          }
        }
        if (expires_at <= Date.now()) {
          alert(t('smExpiresPast', '到期时间已经过去。想让对方立刻失效，请用「撤销并换密码」。'));
          return;
        }
      } else {
        expires_at = undefined;
      }
      if (site_logout_url && !/^https?:\/\//i.test(site_logout_url)) {
        alert(t('smInvalidUrl', '网址格式不正确'));
        return;
      }
    }

    setBusy(true);
    try {
      const site_key = locked && editing ? editing.site_key : await deriveSiteKey(uuid.trim(), site_id, site_password);
      const common = {
        label: label.trim() || site_id,
        site_id,
        domains: domain_list,
        with_storage: withStorage ? 1 : 0,
        expires_at,
        logout_url: site_logout_url || undefined,
      };
      let next: SiteProfile;
      if (editing) {
        next = { ...editing, ...common };
        // 续期后重新开始上传
        if (direction === 'up') next.expired = false;
        // 接收方改了任何一项凭据都要重新派生
        if (direction === 'down') {
          next = { ...next, endpoint: endpoint.trim(), uuid: uuid.trim(), password: site_password, site_key };
        }
      } else {
        next = {
          id: String(short_uid.generate()),
          ...common,
          direction,
          endpoint: endpoint.trim(),
          uuid: uuid.trim(),
          password: site_password,
          site_key,
          crypto_type: setting.crypto_type,
          expire_minutes: setting.expire_minutes,
        };
      }
      await onSubmit(next);
    } catch (error) {
      console.error(error);
      alert(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const submitLabel = editing
    ? t('smSaveEdit', '保存')
    : direction === 'up' ? t('smSaveShare', '保存并上传') : t('smSaveManual', '保存并测试下载');

  return (
    <div className="profile-card space-y-3">
      {!editing && (
        <>
          <Field label={t('serverHost', '服务器地址')}>
            <input type="text" className="form-input" value={endpoint} onChange={e => setEndpoint(e.target.value)} />
          </Field>
          <Field label={t('smSharedUuid', '公用 UUID')}>
            <input type="text" className="form-input" value={uuid} onChange={e => setUuid(e.target.value)} />
          </Field>
          <Field label={t('smSiteUrl', '网站网址')} hint={t('smSiteUrlHint', '回车或点别处后，会自动填好网站标识和域名组')}>
            <input
              type="text"
              className="form-input"
              placeholder={t('smSiteUrlPlaceholder', '粘贴网址或输入域名，如 www.example.com')}
              value={url}
              onChange={e => { setUrl(e.target.value); setPreview(null); }}
              onBlur={applyUrl}
              onKeyDown={e => { if (e.key === 'Enter') applyUrl(); }}
            />
          </Field>
        </>
      )}
      <Field label={t('smSiteLabel', '名称·选填')}>
        <input type="text" className="form-input" value={label} onChange={e => setLabel(e.target.value)} />
      </Field>
      <Field
        label={t('smSiteId', '网站标识')}
        hint={locked
          ? t('smLockedHint', '共享中的网站不能改标识和密码，需要更换请用「撤销并换密码」')
          : t('smSiteIdPlaceholder', '规范化的主域名，参与派生存储键，两边必须一致')}
      >
        <input
          type="text"
          className="form-input"
          disabled={locked}
          value={siteId}
          onChange={e => { setSiteId(e.target.value.trim().toLowerCase()); setPreview(null); }}
        />
      </Field>
      <Field
        label={t('smDomains', '域名组')}
        hint={site_id_missing
          ? t('smSiteIdMissing', '网站标识不在域名组里，该主域名下的 Cookie 不会被带上')
          : t('smDomainsPlaceholder', '一行一个，自动包含子域名。登录态跨多个域名时都写在这里，如 taobao.com 和 tmall.com')}
      >
        <textarea className="form-textarea" rows={3} value={domains} onChange={e => { setDomains(e.target.value); setPreview(null); }} />
      </Field>
      <Field
        label={t('smSitePassword', '该网站的加密密码')}
        hint={locked ? undefined : direction === 'up' ? t('smPasswordHint', '留空则自动生成随机密码') : undefined}
      >
        <input
          type="text"
          className="form-input"
          disabled={locked}
          value={password}
          onChange={e => setPassword(e.target.value)}
        />
      </Field>
      <div>
        <label className="block text-sm font-medium text-gray-600 mb-2">{t('syncLocalStorageOrNot', '是否同步Local Storage')}</label>
        <div className="flex items-center space-x-4">
          <label className="flex items-center">
            <input type="radio" name="site_with_storage" checked={withStorage} onChange={() => { setWithStorage(true); setPreview(null); }} className="mr-2" />
            {t('yes', '是')}
          </label>
          <label className="flex items-center">
            <input type="radio" name="site_with_storage" checked={!withStorage} onChange={() => { setWithStorage(false); setPreview(null); }} className="mr-2" />
            {t('no', '否')}
          </label>
        </div>
      </div>

      {owns_expiry && (
        <>
          <Field
            label={t('smExpires', '到期时间')}
            hint={t('smExpiresTip', '到期后服务器不再向对方提供数据，对方插件会清理本地的登录信息并停止同步。改成新的时间就是续期，对方会自动恢复。')}
          >
            <select
              className="form-select"
              value={expiryChoice}
              onChange={e => { setExpiryChoice(e.target.value); setExpiryTouched(true); }}
            >
              <option value="never">{t('smExpiresNever', '永不到期')}</option>
              {EXPIRE_PRESET_DAYS.map(days => (
                <option key={days} value={String(days)}>{t('smExpiresIn', '$1 天后', [String(days)])}</option>
              ))}
              <option value="custom">{t('smExpiresCustom', '自定义日期时间')}</option>
            </select>
          </Field>
          {expiryChoice === 'custom' && (
            <Field label={t('smExpiresCustomAt', '具体到期时间')}>
              <input
                type="datetime-local"
                className="form-input"
                value={expiryCustom}
                onChange={e => { setExpiryCustom(e.target.value); setExpiryTouched(true); }}
              />
            </Field>
          )}
          <Field
            label={t('smLogoutUrl', '退出登录网址·选填')}
            hint={t('smLogoutUrlWarning', '到期或撤销时，对方插件会先在后台打开这个网址再清理。它会让这个登录在所有设备上失效，包括你自己的浏览器，你需要重新登录。')}
          >
            <input
              type="text"
              className="form-input"
              placeholder="https://www.example.com/logout"
              value={logoutUrl}
              onChange={e => setLogoutUrl(e.target.value)}
            />
          </Field>
        </>
      )}

      {preview && (
        <div className="text-xs text-gray-600">
          <div className="font-medium">
            {preview.total > 0
              ? t('smPreviewSummary', '将带上 $1 条 Cookie，来自 $2 个域名', [String(preview.total), String(preview.rows.length)])
              : t('smPreviewEmpty', '没有匹配到 Cookie。请确认域名组，或先在浏览器里登录该网站')}
          </div>
          {preview.rows.map(row => (
            <div key={row.domain}>· {row.domain}（{row.count}）</div>
          ))}
          {preview.hosts.length > 0 && (
            <div className="mt-1">{t('smPreviewStorage', 'Local Storage：$1', [preview.hosts.join(', ')])}</div>
          )}
          <div className="text-gray-500 mt-1">{t('smPreviewExcluded', '只包含域名组及其子域名，不会像经典模式那样按子串匹配')}</div>
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        <button className="btn btn-primary btn-sm" disabled={busy} onClick={doPreview}>{t('smPreview', '预览')}</button>
        <button className="btn btn-success btn-sm" disabled={busy} onClick={submit}>{submitLabel}</button>
        <button className="btn btn-primary btn-sm" disabled={busy} onClick={onCancel}>{t('smCancel', '取消')}</button>
      </div>
    </div>
  );
};

interface ProfileRowProps {
  profile: SiteProfile;
  busy: boolean;
  onSync: () => void;
  onShare: () => void;
  onEdit: () => void;
  onRotate: () => void;
  onRemove: () => void;
}

const ProfileRow: React.FC<ProfileRowProps> = ({ profile, busy, onSync, onShare, onEdit, onRotate, onRemove }) => {
  const up = profile.direction !== 'down';
  const expired = !!profile.expired || isSiteExpired(profile);
  return (
    <div className="profile-card">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="text-sm font-medium break-all">{profile.label || profile.site_id}</div>
          <div className="text-xs text-gray-500 break-all">
            {profile.site_id} · {t('smDomainCount', '$1 个域名', [String((profile.domains || []).length)])}
          </div>
        </div>
        <span className={`badge ${up ? 'badge-up' : 'badge-down'}`}>
          {up ? `↑ ${t('smDirectionUp', '共享中')}` : `↓ ${t('smDirectionDown', '接收中')}`}
        </span>
      </div>
      <div className="text-xs text-gray-500 mt-1">
        {t('smLastSync', '上次同步：$1 $2', [
          profile.last_sync ? new Date(profile.last_sync).toLocaleString() : t('smNever', '从未'),
          statusText(profile.last_result),
        ])}
      </div>
      {profile.expires_at && (
        <div className="text-xs text-gray-500 mt-1">
          {expired
            ? (
              <>
                <span className="badge badge-expired">{t('smExpired', '已到期')}</span>
                {up && <span className="ml-2">{t('smExpiredUploadHint', '已停止上传，点「编辑」改成新的时间即可续期')}</span>}
              </>
            )
            : t('smExpiresAt', '到期：$1', [formatExpiry(profile.expires_at)])}
        </div>
      )}
      {profile.expires_at && profile.server_expiry === false && (
        <div className="text-xs text-red-600 mt-1">
          {t('smServerNoExpiry', '这台服务器版本太旧，不支持到期保护：你电脑关着的时候，到期后的数据仍然可以被下载。')}
        </div>
      )}
      <div className="flex flex-wrap gap-2 mt-2">
        <button className="btn btn-primary btn-sm" disabled={busy} onClick={onSync}>{t('smSyncNow', '立即同步')}</button>
        {up && (
          <button className="btn btn-primary btn-sm" disabled={busy} onClick={onShare}>{t('smShareCodeBtn', '分享码')}</button>
        )}
        <button className="btn btn-primary btn-sm" disabled={busy} onClick={onEdit}>{t('smEdit', '编辑')}</button>
        {up && (
          <button className="btn btn-danger btn-sm" disabled={busy} onClick={onRotate}>{t('smRotate', '撤销并换密码')}</button>
        )}
        <button className="btn btn-danger btn-sm" disabled={busy} onClick={onRemove}>{t('smRemove', '删除')}</button>
      </div>
    </div>
  );
};

const SiteMode: React.FC = () => {
  const [setting, setSetting] = useState<SiteSyncSetting>(DEFAULT_SETTING);
  const [profiles, setProfiles] = useState<SiteProfile[]>([]);
  const [panel, setPanel] = useState<Panel>({ kind: 'none' });
  const [importText, setImportText] = useState('');
  const [busy, setBusy] = useState('');
  const [shareFor, setShareFor] = useState<SiteProfile | null>(null);
  // 每 30 秒重新渲染一次：「已到期」是按当前时间算出来的，弹窗开着的时候时间也会走
  const [, setClock] = useState(0);

  useEffect(() => {
    const timer = setInterval(() => setClock(n => n + 1), 30000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const init = async () => {
      const classic = await load_data('COOKIE_SYNC_SETTING');
      const stored = await load_data('SITE_SYNC_SETTING');
      let next: SiteSyncSetting = { ...DEFAULT_SETTING };
      if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
        next = { ...next, ...stored };
      } else {
        // 第一次使用时沿用经典模式填过的服务器地址
        next.endpoint = classic?.endpoint || DEFAULT_SETTING.endpoint;
      }
      if (!next.uuid) next.uuid = classic?.uuid || String(short_uid.generate());
      setSetting(next);
      const stored_profiles = await load_data('SITE_PROFILES');
      setProfiles(Array.isArray(stored_profiles) ? stored_profiles : []);
    };
    init();
  }, []);

  // 后台同步会更新上次同步时间、移除已被撤销的网站。
  // 跟着存储变化刷新列表，免得弹窗用旧状态把后台的结果覆盖掉
  useEffect(() => {
    const listener = (changes: Record<string, browser.Storage.StorageChange>, area: string) => {
      if (area !== 'local' || !changes.SITE_PROFILES) return;
      const value = changes.SITE_PROFILES.newValue;
      const next = typeof value === 'string' ? JSON.parse(value) : value;
      setProfiles(Array.isArray(next) ? next : []);
    };
    browser.storage.onChanged.addListener(listener);
    return () => browser.storage.onChanged.removeListener(listener);
  }, []);

  const updateSetting = (patch: Partial<SiteSyncSetting>) => {
    const next = { ...setting, ...patch };
    setSetting(next);
    save_data('SITE_SYNC_SETTING', next);
  };

  const updateProfiles = async (next: SiteProfile[]) => {
    setProfiles(next);
    await save_data('SITE_PROFILES', next);
  };

  const run = async (key: string, job: () => Promise<void>) => {
    setBusy(key);
    try {
      await job();
    } catch (error) {
      console.error(error);
      alert(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy('');
    }
  };

  const regenUuid = () => {
    if (confirm(t('smRegenUuidWarning', '更换后只影响之后新建的共享，已有的共享不受影响。确定更换吗？'))) {
      updateSetting({ uuid: String(short_uid.generate()) });
    }
  };

  // 立即同步后处理结果：到期和撤销的本地清理在 settleSiteSync 里统一执行
  const record = async (profile: SiteProfile, result: any) => {
    const settled = await settleSiteSync(profile, result);
    if (settled === null) {
      // 对方已撤销：本地该网站的数据已经清掉，这条配置不再保留
      await updateProfiles(profiles.filter(item => item.id !== profile.id));
      revokedAlert();
      return;
    }
    await updateProfiles(profiles.map(item => (item.id === profile.id ? settled : item)));
    if (result && result.action === 'expired') {
      expiredAlert(profile.direction);
      return;
    }
    alert(resultMessage(result));
  };

  const syncNow = (profile: SiteProfile) => run('sync:' + profile.id, async () => {
    const result = profile.direction === 'down'
      ? await downloadSiteProfile(profile)
      : await uploadSiteProfile(profile, undefined, undefined, true);
    await record(profile, result);
  });

  const createProfile = async (draft: SiteProfile) => {
    const result = draft.direction === 'down'
      ? await downloadSiteProfile(draft)
      : await uploadSiteProfile(draft, undefined, undefined, true);
    const settled = await settleSiteSync(draft, result);
    const action = result && result.action;
    if (settled === null) throw new Error(t('smImportRevoked', '该共享已被撤销'));
    if (action !== 'done' && action !== 'expired') throw new Error(resultMessage(result));
    if (draft.direction === 'down') {
      // 同一个网站重复导入时替换旧配置，不留两条
      await updateProfiles([
        ...profiles.filter(profile => !(profile.direction === 'down' && profile.site_key === draft.site_key)),
        settled,
      ]);
    } else {
      await updateProfiles([...profiles, settled]);
      setShareFor(settled);
    }
    setPanel({ kind: 'none' });
    // 已经到期的共享照样保存：对方续期后会自动恢复
    if (action === 'expired' && draft.direction === 'down') {
      alert(t('smImportExpired', '该共享已经到期，已保存配置。对方续期后会自动恢复。'));
    }
  };

  const saveEdit = async (next: SiteProfile) => {
    const result = next.direction === 'down'
      ? await downloadSiteProfile(next)
      : await uploadSiteProfile(next, undefined, undefined, true);
    const settled = await settleSiteSync(next, result);
    const action = result && result.action;
    if (settled === null) {
      // 对方已经撤销，这条配置不再保留
      await updateProfiles(profiles.filter(item => item.id !== next.id));
      setPanel({ kind: 'none' });
      revokedAlert();
      return;
    }
    if (action !== 'done' && action !== 'expired') throw new Error(resultMessage(result));
    await updateProfiles(profiles.map(item => (item.id === next.id ? settled : item)));
    setPanel({ kind: 'none' });
    if (action === 'expired') expiredAlert(next.direction);
  };

  const importCodes = async (code: string) => {
    let entries;
    try {
      entries = decodeShareCode(code);
    } catch (error) {
      throw new Error(t('smImportInvalid', '分享码格式不正确'));
    }
    const added: SiteProfile[] = [];
    const lines: string[] = [];
    for (const entry of entries) {
      const profile: SiteProfile = {
        id: String(short_uid.generate()),
        label: entry.n || entry.s,
        site_id: entry.s,
        domains: normalizeDomains(entry.d),
        direction: 'down',
        endpoint: entry.h,
        uuid: entry.u,
        password: entry.p,
        site_key: await deriveSiteKey(entry.u, entry.s, entry.p),
        crypto_type: entry.c || 'legacy',
        with_storage: setting.with_storage ? 1 : 0,
        expire_minutes: setting.expire_minutes,
        expires_at: entry.e || undefined,
        logout_url: entry.o || undefined,
      };
      const result = await downloadSiteProfile(profile);
      const settled = await settleSiteSync(profile, result);
      const action = result && result.action;
      if (settled !== null && (action === 'done' || action === 'expired')) {
        added.push(settled);
        if (action === 'expired') lines.push(`${entry.s}: ${t('smImportExpired', '该共享已经到期，已保存配置。对方续期后会自动恢复。')}`);
      } else {
        lines.push(`${entry.s}: ${resultMessage(result)}`);
      }
    }
    if (added.length > 0) {
      // 同一个网站重复导入时替换旧配置，不留两条
      const keys = new Set(added.map(profile => profile.site_key));
      await updateProfiles([
        ...profiles.filter(profile => !(profile.direction === 'down' && keys.has(profile.site_key))),
        ...added,
      ]);
      setPanel({ kind: 'none' });
    }
    const summary = t('smImportResult', '分享码里有 $1 个网站，成功导入 $2 个', [String(entries.length), String(added.length)]);
    alert(lines.length > 0 ? `${summary}\n${lines.join('\n')}` : summary);
  };

  const rotate = (profile: SiteProfile) => {
    if (!confirm(t('smConfirmRotate', '旧的分享码会作废，持旧码的人将无法再下载，然后生成新的分享码。确定？'))) return;
    run('rotate:' + profile.id, async () => {
      const patch = (data: Partial<SiteProfile>) => profiles.map(item => (item.id === profile.id ? { ...item, ...data } : item));
      // 先打上标记，让后台同步跳过这个网站，免得它把 Cookie 又传回旧键盖掉撤销标记
      await updateProfiles(patch({ revoking: true }));
      const password = String(short_uid.generate());
      const next: SiteProfile = { ...profile, revoking: undefined, password, site_key: await deriveSiteKey(profile.uuid, profile.site_id, password) };
      const revoked = await revokeSiteProfile(profile);
      if (!revoked || revoked.action !== 'done') {
        // 旧分享码还能用，恢复原样
        await updateProfiles(patch({ revoking: undefined }));
        throw new Error(resultMessage(revoked));
      }
      // 从这里起旧分享码已作废，无论新数据传没传上去都要换成新密码
      // 新密码对应新的键，强制上传一次
      const uploaded = await uploadSiteProfile(next, undefined, undefined, true);
      const server_expiry = uploaded && uploaded.server_expiry !== undefined ? uploaded.server_expiry : profile.server_expiry;
      await updateProfiles(patch({ password, site_key: next.site_key, revoking: undefined, server_expiry, last_sync: Date.now(), last_result: uploaded?.action || 'error' }));
      await ensureRevoked(profile);
      if (!uploaded || uploaded.action !== 'done') throw new Error(resultMessage(uploaded));
      setShareFor({ ...next });
    });
  };

  const remove = (profile: SiteProfile) => {
    const up = profile.direction !== 'down';
    const message = up
      ? t('smConfirmRemoveUp', '删除会上传"已撤销"标记，对方的插件会清除该网站的 Cookie 和登录信息。确定删除？')
      : t('smConfirmRemoveDown', '只是从本机移除这条配置，不会删除已经下载的 Cookie。确定？');
    if (!confirm(message)) return;
    run('remove:' + profile.id, async () => {
      if (up) {
        // 和换密码一样先打标记，避免后台同步盖掉撤销标记
        await updateProfiles(profiles.map(item => (item.id === profile.id ? { ...item, revoking: true } : item)));
        const revoked = await revokeSiteProfile(profile);
        const ok = (!revoked || revoked.action !== 'done') ? false : await ensureRevoked(profile);
        if (!ok) {
          if (!confirm(t('smConfirmRemoveAnyway', '撤销标记上传失败，对方浏览器里的 Cookie 不会被删除。仍然要从本机删除这条配置吗？'))) {
            await updateProfiles(profiles.map(item => (item.id === profile.id ? { ...profile } : item)));
            return;
          }
        }
      }
      await updateProfiles(profiles.filter(item => item.id !== profile.id));
      if (shareFor?.id === profile.id) setShareFor(null);
    });
  };

  const togglePanel = (target: Panel) => setPanel(panel.kind === target.kind ? { kind: 'none' } : target);

  return (
    <div>
      <div className="text-xs text-gray-500 mb-4">
        {t('smIntro', '每个网站有独立的加密密码，可以把某一个网站的 Cookie 单独分享给别人。服务器只会看到一串由「公用 UUID + 网站标识 + 网站密码」派生出来的键，拿不到密码就定位不到密文。')}
      </div>

      {/* 全局设置，新建共享时作为默认值 */}
      <div className="space-y-3 mb-4">
        <label className="flex items-center text-sm font-medium text-gray-600">
          <input
            type="checkbox"
            className="mr-2"
            checked={!!setting.enabled}
            onChange={e => updateSetting({ enabled: e.target.checked ? 1 : 0 })}
          />
          {t('smEnable', '启用按网站同步')}
        </label>
        <Field label={t('serverHost', '服务器地址')}>
          <input type="text" className="form-input" value={setting.endpoint} onChange={e => updateSetting({ endpoint: e.target.value })} />
        </Field>
        <Field label={t('smSharedUuid', '公用 UUID')}>
          <div className="flex">
            <div className="relative flex-1">
              <input type="text" className="form-input pl-10 pr-3" value={setting.uuid} onChange={e => updateSetting({ uuid: e.target.value })} />
              <CopyToClipboard text={setting.uuid} onCopy={onCopySuccess}>
                <button className="absolute left-3 top-1/2 transform -translate-y-1/2 text-gray-400 hover:text-gray-600" title={t('smCopy', '复制')}>
                  <CopyIcon />
                </button>
              </CopyToClipboard>
            </div>
            <button className="ml-2 px-3 py-2 bg-gray-500 text-white rounded hover:bg-gray-600" onClick={regenUuid}>
              {t('reGenerate', '重新生成')}
            </button>
          </div>
        </Field>
        <div className="grid grid-cols-[8rem_1fr] gap-3">
          <Field label={t('syncTimeInterval', '同步时间间隔·分钟')}>
            <input type="number" min={1} className="form-input" value={setting.interval} onChange={e => updateSetting({ interval: parseInt(e.target.value) || 10 })} />
          </Field>
          <Field label={t('cryptoAlgorithm', '加密算法')}>
            <select className="form-select" value={setting.crypto_type} onChange={e => updateSetting({ crypto_type: e.target.value })}>
              <option value="legacy">{t('cryptoLegacy', 'CryptoJS(动态IV)')}</option>
              <option value="aes-128-cbc-fixed">{t('cryptoAesCbcFixed', 'AES-128-CBC(固定IV)')}</option>
            </select>
          </Field>
        </div>
        <div>
          <label className="block text-sm font-medium text-gray-600 mb-2">{t('syncLocalStorageOrNot', '是否同步Local Storage')}</label>
          <div className="flex items-center space-x-4">
            <label className="flex items-center">
              <input type="radio" name="site_setting_storage" checked={!!setting.with_storage} onChange={() => updateSetting({ with_storage: 1 })} className="mr-2" />
              {t('yes', '是')}
            </label>
            <label className="flex items-center">
              <input type="radio" name="site_setting_storage" checked={!setting.with_storage} onChange={() => updateSetting({ with_storage: 0 })} className="mr-2" />
              {t('no', '否')}
            </label>
          </div>
        </div>
      </div>

      <div className="flex flex-wrap gap-2 mb-4">
        <button className="btn btn-primary btn-sm" disabled={!!busy} onClick={() => togglePanel({ kind: 'share' })}>
          {t('smAddShare', '共享一个网站')}
        </button>
        <button className="btn btn-primary btn-sm" disabled={!!busy} onClick={() => togglePanel({ kind: 'import' })}>
          {t('smImport', '导入分享码')}
        </button>
        <button className="btn btn-primary btn-sm" disabled={!!busy} onClick={() => togglePanel({ kind: 'manual' })}>
          {t('smManual', '手动添加接收')}
        </button>
      </div>

      {panel.kind === 'share' || panel.kind === 'manual' ? (
        <SiteForm setting={setting} panel={panel} onCancel={() => setPanel({ kind: 'none' })} onSubmit={createProfile} />
      ) : panel.kind === 'edit' ? (
        <SiteForm setting={setting} panel={panel} onCancel={() => setPanel({ kind: 'none' })} onSubmit={saveEdit} />
      ) : panel.kind === 'import' ? (
        <div className="profile-card space-y-3">
          <div className="text-xs bg-red-600 text-white p-3 rounded">
            {t('smImportNotice', '导入后会按同步间隔用对方的 Cookie 覆盖本浏览器里该网站的登录态；对方撤销或分享到期时，本浏览器里这个网站的 Cookie 和登录信息会被清除。')}
          </div>
          <textarea
            className="form-textarea"
            rows={5}
            value={importText}
            onChange={e => setImportText(e.target.value)}
            placeholder={t('smImportPlaceholder', '粘贴 CCSITE1: 开头的分享码')}
          />
          <div className="flex gap-2">
            <button className="btn btn-success btn-sm" disabled={!!busy || !importText.trim()} onClick={() => run('import', () => importCodes(importText))}>
              {t('smImport', '导入分享码')}
            </button>
            <button className="btn btn-primary btn-sm" disabled={!!busy} onClick={() => setPanel({ kind: 'none' })}>
              {t('smCancel', '取消')}
            </button>
          </div>
        </div>
      ) : null}

      {shareFor && <ShareBox profile={shareFor} onClose={() => setShareFor(null)} />}

      {profiles.length === 0 ? (
        <div className="text-sm text-gray-500 mb-4">
          {t('smNoProfiles', '还没有网站。点"共享一个网站"把某个网站给别人，或点"导入分享码"接收别人共享的网站。')}
        </div>
      ) : (
        profiles.map(profile => (
          <ProfileRow
            key={profile.id}
            profile={profile}
            busy={!!busy}
            onSync={() => syncNow(profile)}
            onShare={() => setShareFor(profile)}
            onEdit={() => togglePanel({ kind: 'edit', profile })}
            onRotate={() => rotate(profile)}
            onRemove={() => remove(profile)}
          />
        ))
      )}

      <div className="text-xs text-gray-500 mt-4 pt-3 border-t border-gray-200">
        <div className="font-medium mb-1">{t('smLimitsTitle', '已知限制')}</div>
        <ul className="list-disc pl-4 space-y-1">
          <li>{t('smLimitRevoke', '撤销、换密码或到期只能切断对方以后的下载，收不回已经复制走的 Cookie。要让会话真正失效，可以在网站上改密码、退出所有设备，或者给网站填「退出登录网址」。')}</li>
          <li>{t('smLimitPlaintext', '所有密码和原版一样，以明文保存在本浏览器的存储里。')}</li>
          <li>{t('smLimitOwner', '拿到某个网站密码的人也能往这个网站的数据里写。请只共享自己拥有或已获授权的账号。')}</li>
        </ul>
      </div>
    </div>
  );
};

export default SiteMode;
