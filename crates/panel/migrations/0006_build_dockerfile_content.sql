-- 0006_build_dockerfile_content.sql — 构建历史保存 Dockerfile 原文
--
-- `build_history.dockerfile` 一直是**上下文内的路径**（通常就是 "Dockerfile"），
-- 而镜像详情页需要展示「这个镜像当时是用什么 Dockerfile 构建的」。
-- Docker 的 inspect / history 都不保存 Dockerfile 原文，只能由面板自己记。
-- 源码可能很大，Dockerfile 本身很小（几 KB），所以单独存一列。

ALTER TABLE build_history ADD COLUMN dockerfile_content TEXT NOT NULL DEFAULT '';
