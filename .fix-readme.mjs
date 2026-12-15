import { readFileSync, writeFileSync } from 'node:fs'
let en = readFileSync('README.md', 'utf8')
en = en.replace(
  /The plugin is ready for the curated \[awesome-dsh-plugin\]\(https:\/\/github\.com\/awesome-dsh-plugin\/awesome-dsh-plugin\) catalog\. Its entry file lives at ; submit it as  once the repository is at least one day old \(the catalog enforces that age\)\./,
  'The plugin is ready for the curated [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) catalog. Its entry file lives at `contrib/awesome-dsh-plugin/Chsw-CC__dsh-media-tools.yml`; submit it as `data/plugins/Chsw-CC__dsh-media-tools.yml` once the repository is at least one day old (the catalog enforces that age).',
)
writeFileSync('README.md', en)
let zh = readFileSync('README.zh.md', 'utf8')
if (!zh.includes('awesome-dsh-plugin')) {
  zh = zh.replace('## 许可', '## 生态收录\n\n插件已备好社区目录 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 的收录条目：`contrib/awesome-dsh-plugin/Chsw-CC__dsh-media-tools.yml`。仓库创建满 1 天后，把该文件作为 `data/plugins/Chsw-CC__dsh-media-tools.yml` 提交 PR 即可（目录自动检查仓库年龄）。\n\n## 许可')
}
writeFileSync('README.zh.md', zh)
console.log('fixed')
