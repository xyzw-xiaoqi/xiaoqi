新版客户端代码包放这里（可选，但要真正进 2.58.1 必须有）

为什么：官方 CDN 远程目录 xxz-xyzw-res.hortorgames.com/remote/<bundle>/ 只有资源 bundle
（config.<ver>.json + import/native，ver 来自 /login/manifest 的 bundleVers，config 包用
dataBundleVer）。代码包 main/game/launcher/internal 不在 bundleVers 里，CDN 上也没有
新版 index/settings（/h5web/ /h5/ 都是 1.90.3，/web/ 是 0.22.4，/wx/ /tt/ /bytedance/
等目录 404）。新版代码只在微信/抖音小程序包和 TapTap/Android 包里。

放法：把新版包解出的下面文件按原相对路径放进本目录，重启桌面版即自动改用本地入口，
资源 bundle 仍按 manifest 从 CDN /remote/ 远程加载（game-preload.js 已实现）：
  index.html
  src/settings.<hash>.js
  game-defines.<hash>.js
  main.<hash>.js
  cocos2d-js-min.<hash>.js
  assets/main/ assets/game/ assets/internal/（及 launcher 相关，含 config/index）
  style-mobile.<hash>.css / favicon（有就放）

没有这些文件时自动退回官方 h5web 旧入口，不影响现有功能。
