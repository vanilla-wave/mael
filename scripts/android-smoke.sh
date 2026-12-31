#!/usr/bin/env bash
# Opens the debug APK on a running emulator with Metro on port 8081 and checks that mael shows its
# own screen and did not crash. Used by .github/workflows/native.yml.
set -euo pipefail
apk="$1"
package=app.listy.notes

adb install -r "$apk"
adb reverse tcp:8081 tcp:8081
adb logcat -c
adb shell monkey -p "$package" -c android.intent.category.LAUNCHER 1 >/dev/null

shown=''
for _ in $(seq 1 60); do
  sleep 5
  adb shell uiautomator dump /sdcard/screen.xml >/dev/null 2>&1 || continue
  adb exec-out cat /sdcard/screen.xml > screen.xml
  if grep -qaE 'Сохранено локально|Показать боковую панель' screen.xml; then
    shown=yes
    break
  fi
done
sleep 10

adb exec-out screencap -p > screen.png || true
adb logcat -d > logcat.txt || true
echo 'texts on screen:'
grep -aoE '(text|content-desc)="[^"]+"' screen.xml | sort -u | head -n 40 || true
pid=$(adb shell pidof "$package" || true)
echo "pid: ${pid:-none}"
if grep -E "FATAL EXCEPTION|ReactNativeJS: .*(Error|Exception)" logcat.txt; then
  echo 'mael crashed or threw at start' >&2
  exit 1
fi
if [ -z "$pid" ] || [ -z "$shown" ]; then
  echo 'mael did not open its screen' >&2
  exit 1
fi
echo 'mael opened its screen and is running'
