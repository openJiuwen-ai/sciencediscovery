# 手写与草图

公式往往写比打快。在已打开的会话中，输入框旁的笔形按钮会打开一个画板：用手写笔、手指或鼠标书写或画图，由模型识别，核对文字后放入你的消息。附加的图片（例如黑板照片）也可以用同样的方式识别。

## 前提

- **能读取图像的模型。** 画板只提供标记为可读取图像（`vision`）的模型。添加模型时，该标记由服务商的模型列表或模型目录给出；没有此标记的模型不会出现在画板中。若没有任何已配置模型能读取图像，画板会说明这一点，并且不会识别。
- **识别库。** 识别由 gateway Python 环境中的 `stevin_ink` 库完成，即 [Stevin 仓库](https://github.com/ThinkFlowLab/stevin/tree/main/ink)中的 `stevin-ink` 包，安装命令为 `uv pip install --python .sciencediscovery-data/envs/gateway/bin/python "stevin-ink @ git+https://github.com/ThinkFlowLab/stevin#subdirectory=ink"`。未安装时，画板显示服务端给出的说明（“Handwriting reading is not installed in this build”），并且不会识别。`SCIENCE_AGENT_INK_PYTHON_PATH` 可指定装有该库的其他解释器（见[配置](../reference/configuration.md)）。

不需要安装 Stevin，也不使用 Stevin 的任何界面：识别库在 ScienceDiscovery 内运行，使用你选择的模型。

## 书写与识别

1. 在已打开的会话中，选择 **手写或草图**（上传按钮旁的笔）。
2. 书写或绘制。**撤销**（或 Ctrl+Z / Cmd+Z）去掉最后一笔，**清除**去掉全部笔画。手写笔的橡皮端会擦去它碰到的笔画。关闭画板不会丢失笔迹，直到你插入结果或离开该会话。
3. 选择用于识别的模型。勾选 **同时列出命题、定义和问题**，会把识别内容中的陈述列为带类型的条目；这需要第二次模型调用。
4. 选择 **识别**。画板显示模型看到的图像、识别出的书写类型（公式、多行或图），以及文字（LaTeX 写在 `$` 之间），图则给出描述。
5. 如有需要先修改文字，再选择 **插入消息**。文字会接在你的草稿之后；在你发送之前不会发出任何内容。笔迹会以 PNG 附件随消息保存，会话因此保留这幅图。

要识别已附加的 PNG 或 JPEG，选择输入框上方该文件卡片上的 **识别**。画板按文件上传后的位置读取它，不会再复制一份。

桌面应用以源文本显示 LaTeX，不渲染公式。Agent 读取的就是写出的 LaTeX。

## 领域

告诉模型的内容、可列出的条目类型及使用的记法合称为一个 *profile*。第一个是数学。为其他领域添加 profile，只需在 `services/gateway/src/sciencediscovery_gateway/ink_profiles.py` 中增加一项；当有多个 profile 时，画板会提供 **领域** 选择并记住你的选择。

## 费用与限制

- 每次识别是一次模型调用，列出条目时为两次。消耗记入该会话的用量，类型为 `ink-reading`。
- 模型通过 ScienceDiscovery 自身的模型配置访问：识别器只获得针对一次识别、一个模型的授权，从不获得服务商密钥，授权随识别结束而失效。
- 每个会话同时只进行一次识别。识别两分钟后停止。
- 画板最多容纳 400 笔。图片最大 5 MB。

接口见 [REST API 参考](../reference/rest-api.md#手写与草图)。
