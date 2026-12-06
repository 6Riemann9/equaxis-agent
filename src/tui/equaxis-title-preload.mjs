import { installProcessTitleGuard } from "./equaxis-terminal-title.mjs";

// 在 Pi CLI 入口 setupCli() 执行 process.title = "pi" 之前安装零污染标题守卫。
installProcessTitleGuard({
  cwd: process.cwd(),
  isTTY: Boolean(process.stdout.isTTY),
  stdout: process.stdout
});
