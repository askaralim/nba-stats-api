# Swish NBA 数据同步

上海 ECS 的 API 使用 `SWISH_SNAPSHOT_READS=games,teams,players,league` 和 `SWISH_RDS_FINALS=true`。球队排名、赛季榜、球队目录沿用已有表，比赛、球队和球员的详情读 `swish_v1.nba_snapshots`，完赛事实读 `public`。上游请求由独立任务发出。API 的新闻定时采集、翻译、完赛后按需生成和持久化仍由原流程处理。保持 `DISABLE_PUSH_CRON=true`。

## 配置和顺序

1. 在已具备完赛表、API 缓存和当前赛季记录的 swish 库上，用 swish_admin 执行 [snapshots.sql](snapshots.sql)。swish_api 对新表只有 SELECT 权限。API 与联盟任务需要 `PGOPTIONS=-csearch_path=swish_v1,public`。
2. 采集器用独立的 swish_collector 连接。依次运行 `node scripts/swish/sync.js games`、`history`、`teams`、`players`（后面三项替换末尾参数）。history 只补 public.games 涉及的比赛日及详情。每个模式可加一个正整数限制试采次数。运行 `node scripts/swish/league.js` 使用 API 数据库配置，不设置快照读取开关。
3. 核对 [systemd](systemd/) 单元中的路径和本次发布目录。校验并安装 swish-sync@.service、三个具体实例的 timer 和 swish-league.service/timer。启用四个 timer。已有 swish-finals.service、swish-finals.timer 的附加配置分别使用 finals-snapshots.conf、finals-timer.conf，目标文件均为对应单元目录下的 snapshots.conf。
4. 确认采集日志、入库覆盖率、已完赛比分、近五场及新旧接口字段。用禁用外部 fetch 的隔离进程验证核心读取和缺失处理。最后将 api-snapshots.conf 安装为 swish-api.service.d/snapshots.conf，保留 jobs.conf。重载 systemd，重启 API。核对 /health、实际进程开关及公网读接口。
5. 回退时移出本次增加的 API 附加配置，重载并重启 API。若归档也需要回退，移出两个 finals 附加配置并重载、重启其 timer。必要时停用四个新 timer。保留原程序目录和 RDS 数据。

## 运行检查

生产 swish_api 角色最多允许 8 个连接。通过 SWISH_DB_POOL_MAX 给单个 API 进程分配 6 个、联盟任务分配 1 个，保留 1 个余量。启动额外进程时需把它的连接池计入总数。其他同步使用 swish_collector。

| 任务 | 调度和范围 |
| --- | --- |
| swish-sync@games | 上轮结束 15 秒后再检查。美东当天前 3 天到后 7 天。直播每轮采集，近开赛约 1 分钟，远期约 1 小时，完赛约 6 小时。 |
| swish-finals | 每 3 分钟检查最近 4 个美东比赛日的完赛，补缺并每日复核。 |
| swish-sync@teams | 每 5 分钟检查。赛程 15 分钟、球队统计 30 分钟、名单和资料 1 小时。 |
| swish-sync@players | 每 15 分钟检查。近五场用本季常规赛完赛记录。赛季数据 6 小时，基础资料、履历、高阶数据 24 小时。新归档可提前刷新统计。 |
| swish-league | 每 15 分钟检查排名、球队目录和赛季榜。复用现有表的刷新周期。 |

检查 `systemctl list-timers "swish*"`、各 service 的 Result 和日志中的 attempts、written、failed。快照时间是开始抓取的时间，旧请求不能覆盖新结果。采集异常保留上次成功的内容。未同步的比赛日返回 503 SNAPSHOT_PENDING，确认无比赛返回 200 和空列表。个别球员上游尚无资料时使用 unavailable 标记，避免替换已有有效内容。赛季交替需核对 league_seasons 当前行、环境中的默认赛季及新阶段覆盖率。

### Postgame coverage

Install `systemd/swish-editorial@.service` and `systemd/swish-editorial@.timer` with `scripts/swish/editorial.js` and the matching `services/swishEditorial.js`. Enable the games and players timer instances. Each checks the previous Eastern slate at 03:15, 05:15 and 08:15 America/New_York, independently of app traffic.

- games checks final games and uses the same reviewed revisions, stored AI and generation path as the summary API.
- players selects the top ten by GIS from final games and checks for persisted briefs after generation. A fallback sentence does not count as a saved brief.
- A nonempty missing list causes a failed unit result. Inspect the journal and API2D status before manually starting a failed instance. The next scheduled pass reads existing rows before requesting missing keys. No schema changes or push tasks.
- To stop scheduled generation, disable both timer instances with --now. Existing content remains in RDS.
