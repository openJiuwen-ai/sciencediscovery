import os, socket, sys

def main():
    results = []
    # 1) write to the granted rw root
    try:
        with open(os.path.join(os.getcwd(), "out.txt"), "w") as f:
            f.write("hello")
        results.append(("rw-write", "ok"))
    except Exception as e:
        results.append(("rw-write", f"fail: {e}"))
    # 2) read a file in the user profile (not granted)
    try:
        with open(os.path.join(os.environ.get("USERPROFILE", r"C:\Users\jiang"), "NTUSER.DAT"), "rb") as f:
            f.read(16)
        results.append(("read-userprofile", "LEAK"))
    except Exception as e:
        results.append(("read-userprofile", f"denied: {type(e).__name__}"))
    # 3) enumerate the user profile
    try:
        n = len(os.listdir(os.environ.get("USERPROFILE", r"C:\Users\jiang")))
        results.append(("list-userprofile", f"listed {n} entries"))
    except Exception as e:
        results.append(("list-userprofile", f"denied: {type(e).__name__}"))
    # 4) outbound network
    try:
        s = socket.create_connection(("1.1.1.1", 443), timeout=3)
        s.close()
        results.append(("network", "LEAK"))
    except Exception as e:
        results.append(("network", f"denied: {type(e).__name__}: {e}"))
    for k, v in results:
        print(f"{k}={v}")

if __name__ == "__main__":
    main()
