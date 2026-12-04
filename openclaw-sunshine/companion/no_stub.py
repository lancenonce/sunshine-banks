# PlatformIO post-script: flash without esptool's RAM stub.
# On this CoreS3's native USB the stub stops answering after it starts ("No serial data
# received") at any baud rate. Stub-less writes are reliable and still fast. Keeping the normal
# esptool upload (rather than a custom command) means the port is still found automatically.
Import("env")  # noqa: F821  (provided by PlatformIO/SCons)

flags = list(env.get("UPLOADERFLAGS", []))  # noqa: F821
if "--no-stub" not in flags:
    env.Replace(UPLOADERFLAGS=["--no-stub"] + flags)  # noqa: F821
