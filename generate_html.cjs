const fs = require('fs');
const urls = JSON.parse(fs.readFileSync('direct_urls.json', 'utf8'));

let html = '            <div class="gallery-grid">\n';
for (const url of urls) {
    html += `                <div class="gallery-item" style="background-image: url('${url}'); background-size: cover; background-position: center; cursor: pointer; border-radius: 8px;" onclick="window.open('${url}', '_blank')"></div>\n`;
}
html += '            </div>';

fs.writeFileSync('gallery_replacement.html', html);
console.log("Done");
