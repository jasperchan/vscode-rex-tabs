# Third-party notices

`rexlink.js`, this extension's client for the Rex server, was written with two MIT-licensed
community projects open as references, and parts of it follow them closely. Their licences
require the notices below to travel with it.

## Claude Code Sessions Manager

https://github.com/tult98/claude-code-sessions-manager

The way a terminal is attached and painted follows `src/rexTerminal.ts`: skipping the snapshot at
the head of the stream, painting from the terminal's `format` method, holding output that arrives
during a paint, and repainting once the stream is quiet.

```
MIT License

Copyright (c) 2026 Tu Le

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## rexattach (rexa)

https://github.com/Clete2/rexattach

The order of calls when attaching (`size`, take ownership, `resize`, open the stream), the
arguments given to `format`, sending keystrokes through `write`, and the rule for dropping a local
emulator's replies to terminal queries follow rexa's `attach.rs`, `data.rs` and `keys.rs`.

```
MIT License

Copyright (c) 2026 Clete Blackwell II

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Also consulted

The check for where the snapshot at the head of a terminal stream ends matches the ones in
[rex-rune](https://github.com/shuv1337/rex-rune) and [tuios](https://github.com/Gaurav-Gosain/tuios),
both MIT-licensed. No code was copied from them.

Rex is a product of Superlogical, Inc. This extension is unofficial and is not affiliated with or
endorsed by Superlogical.
