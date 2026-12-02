// 返回手势的双路径汇合层。
//
// 事故形态：旧实现只在页面里拦截返回事件（拦截后自己关对话框）。但某些系统在
// 对话框（尤其系统/原生层或容器托管的弹层）弹出时，返回事件不会传到页面：
// 页面拦截器根本不执行，系统按默认行为退出页面，而我们自绘的对话框还留在后台，
// 随后状态恢复又把它弹回来。
//
// 修法是同时接两条入口，且它们汇入 controller 的同一个幂等关闭：
//   路径 A —— 页面收到返回事件：router.pageBack() → controller.handlePageBack()
//             有框关框，无框才 navigate_back；
//   路径 B —— 系统先关了对话框：平台 dismiss 回调 → router.systemDismissed(id)
//             → controller.notifySystemDismiss(id) 同步栈。
// 真实平台映射：浏览器/WebView 的 history.pushState + popstate、Android 的
// OnBackPressedDispatcher / Dialog.setOnCancelListener、iOS 交互返回等，
// 都可以在适配层把事件翻译成这两个入口之一。

export const BACK_CHANNELS = Object.freeze({
  PAGE: 'page-back', // 路径 A：事件到达页面
  SYSTEM_DISMISS: 'system-dialog-dismiss', // 路径 B：系统已关闭对话框
  DEFAULT_EXIT: 'default-exit', // 无人拦截时的平台默认（退出页面）——旧实现的坑
});

// 把 controller 的两个入口包装成路由；可选注入 nav 栈与 exitPage 作为无框时的落地
export function createBackRouter(controller, { nav = null, exitPage = null } = {}) {
  return {
    // 路径 A：注册给页面的返回拦截器
    pageBack() {
      const result = controller.handlePageBack();
      if (result.action === 'navigate_back') {
        if (nav && typeof nav.back === 'function') {
          const navResult = nav.back();
          return { ...result, via: 'nav', nav: navResult };
        }
        if (typeof exitPage === 'function') {
          exitPage();
          return { ...result, via: 'exit', exited: true };
        }
        return { ...result, via: 'none' };
      }
      return result;
    },

    // 路径 B：平台报告「对话框被系统关闭了」
    systemDismissed(id) {
      return controller.notifySystemDismiss(id);
    },

    // 一次性把两条路径挂到平台返回总线上；返回注销函数
    attach(bus) {
      const offPage = bus.onPageBack(() => this.pageBack());
      const offSystem = bus.onSystemDialogDismiss((id) => this.systemDismissed(id));
      return () => {
        offPage?.();
        offSystem?.();
      };
    },
  };
}

// 平台返回事件总线（纯模型，用于测试与 bench 复现两类系统行为）。
// mode:
//   'page-event'      ：返回事件始终投递到页面 JS（路径 A）
//   'system-dismiss'  ：有对话框时由系统/弹层消费返回并触发系统关闭回调（路径 B）；
//                       没有对话框时返回事件落到页面（第二次返回正常退出）
//   'default-exit'    ：不做任何对话框路由，pressBack 直接走默认退出（复现旧 bug）
export function createPlatformBackBus({ mode = 'page-event', controller = null, defaultExit = null } = {}) {
  const pageHandlers = new Set();
  const systemHandlers = new Set();

  return {
    mode,
    onPageBack(fn) {
      pageHandlers.add(fn);
      return () => pageHandlers.delete(fn);
    },
    onSystemDialogDismiss(fn) {
      systemHandlers.add(fn);
      return () => systemHandlers.delete(fn);
    },
    // 模拟用户按一次系统返回键，返回本次投递的完整记录
    pressBack() {
      const hasDialog = !!controller?.top;

      if (mode === 'default-exit') {
        defaultExit?.();
        return { channel: BACK_CHANNELS.DEFAULT_EXIT, handled: false, hasDialog, results: [] };
      }

      if (mode === 'system-dismiss' && hasDialog) {
        const id = controller.top.id;
        const results = [...systemHandlers].map((fn) => fn(id));
        const handled = results.length > 0 && results.every((r) => r != null);
        if (!handled) defaultExit?.();
        return { channel: BACK_CHANNELS.SYSTEM_DISMISS, id, handled, results };
      }

      const results = [...pageHandlers].map((fn) => fn());
      const handled = results.length > 0 && results.every((r) => r != null);
      if (!handled && !hasDialog) defaultExit?.();
      return { channel: BACK_CHANNELS.PAGE, handled, results };
    },
  };
}
