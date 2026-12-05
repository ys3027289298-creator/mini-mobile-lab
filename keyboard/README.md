# keyboard

`node --test` 跑自检。

## 底部输入框被键盘遮挡的三个数

1. **键盘高度的取值方式**：只认系统键盘通知上报的实际帧，不写死常量。
   iOS 用 `UIKeyboardWillChangeFrameNotification` 的 `UIKeyboardFrameEndUserInfoKey`，
   Android 用 `WindowInsetsCompat.getInsets(ime())`，Web 用 `visualViewport` 变化事件。
   候选栏、工具栏的高度已包含在系统帧里（`keyboardFrameFromNotification`），不再额外加。
2. **滚动的目标位置**：可见区中部，不是上沿。量 = 光标底边 − 可见区高度的一半
   （`caretScrollAmount`）。中部是「输入框露得多」与「上下文被推走」的折中。
3. **光标的判定**：多行输入框按光标位置滚，不按整个框滚，否则第三行光标仍在键盘下。
   有直接接口时用接口返回的光标矩形；没有直接接口时按行测量
   （`measureCaret`：输入框顶 + 行号 × 行高，行号见 `caretLine`）。

三个结论与平台实测值的误差不得超过两成（`withinTolerance`）。

## 可见区怎么算

用键盘帧与容器矩形**相交**求（`visibleRegion`），不能用「屏幕高度减键盘高度」：
容器带安全区偏移、转屏后不占满整屏时，减法把两个坐标系的高度硬减，会算错。
横屏反例见测试。

## 两种做法对照

- `scroll-page` 滚整个页面：内容自然跟随、上下文不断，但要管整页滚动与位置恢复，成本高
- `lift-input` 输入框自己上移：实现简单，但脱离文档流，可能遮住上面内容

按实现成本与视觉连贯性打分排序（`chooseStrategy`），默认权重下选滚整页；
只看成本时选输入框上移。平分按字典序，保证排序稳定。

## 确定性

所有计算都是纯函数，无随机、无时钟。`reduceLayout` 重放整串键盘/选区/滚动事件，
同一串输入重放两次得到完全相同的位置。
