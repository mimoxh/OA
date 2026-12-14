// 测试预加载（package.json 的 test 脚本用 --import 加载）：部分日期断言按 Asia/Shanghai 写死，
// 这里在任何测试代码读日期之前固定时区，让非东八区机器（如 Windows 上的 America/Los_Angeles）结果一致；
// node 测试运行器的每个文件子进程既继承这里设置的环境变量，也会再次预加载本文件。
process.env.TZ = "Asia/Shanghai";
