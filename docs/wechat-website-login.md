# 网站微信扫码登录

这条线使用微信开放平台的**网站应用**，不是微信支付的商户配置。默认不开放。账号密码、现有企业资料、报告、余额和积分不改。普通账号首次扫码后自行选择用原账号确认绑定，或注册一个新账号；后续扫描同一个微信直接登入。管理员仍用密码。不会按微信昵称、手机号或支付身份自动匹配账号。

## 上线前

1. 在[微信开放平台](https://open.weixin.qq.com/)进入「管理中心 → 网站应用」，确认应用审核通过且开通「微信登录」。
2. 授权回调域填写 `tax.heyaokeji.com`。网站实际回调地址为 `https://tax.heyaokeji.com/api/auth/wechat/callback`。
3. 备份生产 D1 后，执行 `migrations/0018_wechat_website_login.sql`。迁移只创建四张新表及索引，不修改现有用户或积分数据。
4. 在 Cloudflare Pages 服务端配置 `WECHAT_LOGIN_APP_ID`、`WECHAT_LOGIN_APP_SECRET`（Secret）、`WECHAT_LOGIN_ORIGIN=https://tax.heyaokeji.com`。不要使用 `VITE_` 变量，不在聊天或 Git 中发密钥。支付相关配置不改。
5. 首次联调只设置 `WECHAT_LOGIN_ENABLED=pilot` 和 `WECHAT_LOGIN_PILOT_USER_ID`（Test2 实际内部用户 ID），不设为 `true`。用 Test2 在同一浏览器密码登录一次，再退出，30 分钟内会看到「微信扫码登录」。先扫码取消，再用原账号密码确认绑定；退出后复扫，核对用户 ID、原资料及积分。换一个未用 Test2 密码登录的浏览器，应当看不到入口；试点期间不开放微信注册。
6. 试点通过、确认对普通用户开放后，才设置 `WECHAT_LOGIN_ENABLED=true` 并重新部署。用未绑定的测试微信验证注册，并确认原密码登录正常。

撤回时只需关闭 `WECHAT_LOGIN_ENABLED`，然后重新部署。不要删除现有绑定表。微信授权码、令牌、昵称和头像不存入系统；系统只留用于识别绑定的摘要。微信身份不会用于付款。
