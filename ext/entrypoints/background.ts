import { upload_cookie, download_cookie, load_data, save_data, sleep, uploadSiteProfile, downloadSiteProfile, browser_load_all, isSiteExpired, settleSiteSync } from '../utils/functions';
import type { SiteProfile, SiteSyncSetting } from '../utils/functions';
import browser from 'webextension-polyfill';

// 按网站模式：每个配置各自上传或下载，互不影响
async function syncSiteProfiles(): Promise<void> {
  const setting: SiteSyncSetting = await load_data("SITE_SYNC_SETTING");
  const profiles: SiteProfile[] = await load_data("SITE_PROFILES");
  // 没配置时 load_data 返回 []，不是数组就当作没有网站
  const list = Array.isArray(profiles) ? profiles : [];
  if (!setting?.enabled || !Array.isArray(profiles) || list.length === 0) return;

  // Get current minute count
  const now = new Date();
  const minute_count = (now.getDate() * 24 + now.getHours()) * 60 + now.getMinutes();
  const interval = Number(setting.interval) || 10;

  // If current minute count is divisible by interval, execute sync
  const tick = interval < 1 || minute_count % interval == 0;

  // 到期的接收配置不等同步间隔：每一分钟都去向服务器确认一次，到期后大约一分钟内生效。
  // 以服务器的回答为准：上传方如果已经续期，这里拿到的是新数据，不会被误清
  const due = list.filter(profile =>
    profile.direction == 'down' && profile.expires_at && !profile.revoking &&
    Date.now() >= profile.expires_at && profile.wiped_for !== profile.expires_at);
  if (!tick && due.length === 0) return;
  console.log(`Execute site sync ${tick ? `${minute_count} ${interval}` : 'expiry check'}`);

  // 所有上传配置共用同一份快照，整轮只读一次；这一轮没有要上传的网站就不读
  const queue = tick ? list : due;
  let allCookies: any[] | undefined;
  let allLS: any = null;
  if (queue.some(profile => profile.direction != 'down')) {
    try {
      allCookies = await browser.cookies.getAll({ partitionKey: {} });
    } catch (error) {
      console.log("read cookies error", error);
      return;
    }
  }

  // 每个网站处理完后的状态；null 表示这条配置已被撤销、需要移除
  const settled: { [id: string]: SiteProfile | null } = {};
  for (const snapshot of queue) {
    // 处理每个网站前重新读一次：弹窗里可能正在撤销或换密码
    const stored: SiteProfile[] = await load_data("SITE_PROFILES");
    const profile = Array.isArray(stored) ? stored.find((item: SiteProfile) => item.id === snapshot.id) : undefined;
    if (!profile || profile.revoking) continue;
    // 已到期的共享不再上传，续期后自动恢复
    if (profile.direction != 'down' && isSiteExpired(profile)) continue;
    try {
      let result;
      if (profile.direction == 'down') {
        result = await downloadSiteProfile(profile);
      } else {
        if (profile.with_storage && allLS === null) allLS = await browser_load_all('LS-');
        result = await uploadSiteProfile(profile, allCookies, allLS);
      }
      // 到期或撤销时的本地清理在这里执行
      settled[profile.id] = await settleSiteSync(profile, result);
      console.log("site sync", profile.site_id, result && result.action);
    } catch (error) {
      console.log("site sync error", profile.site_id, error);
      settled[profile.id] = { ...profile, last_sync: Date.now(), last_result: 'error' };
    }
    await sleep(300);
  }

  // 回写状态前重新读一次，只更新同步产生的字段，避免覆盖这期间在弹窗里做的修改
  const fresh: SiteProfile[] = await load_data("SITE_PROFILES");
  if (!Array.isArray(fresh)) return;
  const merged = fresh
    .filter(profile => settled[profile.id] !== null)
    .map(profile => {
      const settled_profile = settled[profile.id];
      if (!settled_profile) return profile;
      return {
        ...profile,
        last_sync: settled_profile.last_sync,
        last_result: settled_profile.last_result,
        server_expiry: settled_profile.server_expiry,
        // 接收方的到期时间和退出网址以服务器返回的为准；上传方的这两项只由弹窗修改
        ...(profile.direction == 'down' ? {
          expires_at: settled_profile.expires_at,
          expired: settled_profile.expired,
          wiped_for: settled_profile.wiped_for,
          logout_url: settled_profile.logout_url,
        } : {}),
      };
    });
  await save_data("SITE_PROFILES", merged);
}

export default defineBackground(() => {
  console.log('CookieCloud Background Script Started', { id: browser.runtime.id });

  browser.runtime.onInstalled.addListener(function (details) {
    if (details.reason == "install") {
      browser.alarms.create('bg_1_minute', {
        when: Date.now(),
        periodInMinutes: 1
      });
    }
    else if (details.reason == "update") {
      browser.alarms.create('bg_1_minute', {
        when: Date.now(),
        periodInMinutes: 1
      });
    }
  });

  browser.alarms.onAlarm.addListener(async a => {
    if (a.name == 'bg_1_minute') {
      // 先跑按网站模式：下面的经典逻辑在保活分支里会提前 return
      await syncSiteProfiles();

      // console.log( 'bg_1_minute' );
      const config = await load_data("COOKIE_SYNC_SETTING");
      if (config) {
        if (config.type && config.type == 'pause') {
          console.log("Pause mode, no sync");
          return true;
        }

        // Get current minute count
        const now = new Date();
        const minute = now.getMinutes();
        const hour = now.getHours();
        const day = now.getDate();
        const minute_count = (day * 24 + hour) * 60 + minute;

        if (config.uuid) {
          // If current minute count is divisible by interval, execute sync
          if (parseInt(config.interval) < 1 || minute_count % config.interval == 0) {
            // Start sync
            console.log(`Execute sync ${minute_count} ${config.interval}`);
            if (config.type && config.type == 'down') {
              // Download cookies from server and write to local
              const result = await download_cookie(config);
              if (result && result['action'] == 'done') 
                console.log("Download success");
              else
                console.log(result);
            } else {
              const result = await upload_cookie(config);
              if (result && result['action'] == 'done') 
                console.log("Upload success");
              else
                console.log(result);
            }
          } else {
            // console.log(`Not sync time yet ${minute_count} ${config.interval}`);
          }
        }

        if (config.keep_live) {
          // Split by lines, each line format: url|interval
          const keep_live = config.keep_live?.trim()?.split("\n");
          for (let i = 0; i < keep_live.length; i++) {
            const line = keep_live[i];
            // 如果 line 以 #开头，则跳过
            if (line.trim().startsWith("#")) continue;
            const parts = line.split("|");
            const url = parts[0];
            const interval = parts[1] ? parseInt(parts[1]) : 60;
            if (interval > 0 && minute_count % interval == 0) {
              // Start visit
              console.log(`keep live ${url} ${minute_count} ${interval}`);
              
              // Check if target page is already open, if so, don't open again
              // Besides being unnecessary, it also avoids duplicate opening due to network delays
              const [exists_tab] = await browser.tabs.query({"url": `${url.trim().replace(/\/+$/, '')}/*`});
              if (exists_tab && exists_tab.id) {
                console.log(`tab exists ${exists_tab.id}`, exists_tab);
                if (!exists_tab.active) {
                  // refresh tab
                  console.log(`Background status, refresh page`);   
                  await browser.tabs.reload(exists_tab.id);
                } else {
                  console.log(`Foreground status, skip`);   
                }
                return true;
              } else {
                console.log(`tab not exists, open in background`);
              }

              // chrome tab create 
              const tab = await browser.tabs.create({"url": url, "active": false, "pinned": true});
              // Wait 5 seconds then close
              await sleep(5000);
              if (tab.id) {
                await browser.tabs.remove(tab.id);
              }
            }
          }
        }
      }
    }
  });
});
