# Optional compact command output

RTK is an optional local CLI output filter. It is not required to build or test
QuestDrop and must not be installed by setup or CI.

If `rtk` is already available, use its supported wrappers where helpful:

```sh
rtk git status
rtk git diff
rtk ls
```

Check `rtk <command> --help` before using an unfamiliar wrapper. Preserve exit
codes and inspect raw output when a summary omits a failure's details. Otherwise
use the ordinary commands directly. Never filter secrets in lieu of keeping
them out of command output.
