// 渲染带样式文件的页面组件时用：测试进程没有打包器，import "./x.css" 当作空模块。必须在页面之前导入
require.extensions[".css"] = () => {};
