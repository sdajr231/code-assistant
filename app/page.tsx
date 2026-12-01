import { Workbench } from "./workbench";

// 打开首页时，Next.js 从这里渲染 Workbench。想跟着一条消息读代码，可以先看 Workbench 里的 submitTurn。
export default function Home() {
  return <Workbench />;
}
