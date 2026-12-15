# Handwriting and sketches

A formula is often quicker to write than to type. In an open conversation, the composer's pen button opens a sketchpad: write or sketch on it with a pen, a finger or the mouse, have a model read it, check the text, and put it into your message. An image you attached, such as a photo of a blackboard, is read the same way.

## What you need

- **A model that reads images.** The pad offers only models marked as reading images (`vision`). A provider's listing or the model catalog sets the mark when a model is added; a model without it is not offered. Where the listing does not say (DeepSeek's own API, a model typed by hand), open the model in **Settings → Models** and turn on **Reads images**. When no configured model reads images, the pad says so and does not read. A reading runs with the model's thinking turned off, whatever its settings say: a transcription gains nothing from it, and a thinking model can take longer than a reading may.
- **The reading library.** Recognition is done by the `stevin_ink` library in the gateway's Python environment: the `stevin-ink` package from [Stevin's repository](https://github.com/ThinkFlowLab/stevin/tree/main/ink), published on PyPI as [`stevin-ink`](https://pypi.org/project/stevin-ink/). It is a dependency of the gateway, so it is installed with the gateway's environment and nothing needs installing by hand. Where it is missing all the same, the pad shows the sentence the server gives ("Handwriting reading is not installed in this build") and does not read. `SCIENCE_AGENT_INK_PYTHON_PATH` names another interpreter that has it (see [Configuration](../reference/configuration.md)).

No Stevin installation is needed, and nothing of Stevin's interface is used: the library runs inside ScienceDiscovery, on the model you choose.

## Writing and reading

1. In an open conversation, select **Write or sketch** (the pen beside the upload button).
2. Write or draw. **Undo** (or Ctrl+Z / Cmd+Z) removes the last stroke and **Clear** removes them all. A pen's eraser end erases the strokes it touches. Closing the pad keeps the drawing until you insert it or leave the conversation.
3. Choose the model that reads it. Tick **Also list claims, definitions and questions** to have the reading's statements listed as typed items. They come from the same model call as the reading.
4. Select **Read**. The pad shows the image the model was shown, what kind of writing it found (a formula, several lines, or a drawing), and the text: the writing with LaTeX between `$` signs, and any drawing described in words. A drawing is described, and the items are written, in the interface's language; the writing itself is transcribed as written, never translated.
5. Correct the text if needed and select **Insert into message**. The text is added after your draft; nothing is sent until you send it. The drawing is attached to the message as a PNG, so the conversation keeps it.

To read an attached PNG or JPEG, select **Read** on its card above the input. The pad reads the file where it was uploaded and does not make a second copy.

The desktop app shows LaTeX as source rather than rendered formulas. The agent reads the LaTeX as written.

## Subjects

What the model is told, the kinds of item it may list and the notation it writes form a *profile*. The first is mathematics. A profile for another field is one entry in `services/gateway/src/sciencediscovery_gateway/ink_profiles.py`; when there is more than one, the pad offers a **Subject** choice and remembers it.

## Cost and limits

- Each reading is one model call, with or without items. The spend is recorded in the conversation's usage as `ink-reading`.
- The model is reached through ScienceDiscovery's own model configuration: the reader receives a grant for one reading on one model, never the provider's key, and the grant ends with the reading.
- One reading at a time per conversation. A reading stops after two minutes.
- The pad takes up to 400 strokes. An image may be at most 5 MB.

The routes are listed in the [REST API reference](../reference/rest-api.md#handwriting-and-sketches).
