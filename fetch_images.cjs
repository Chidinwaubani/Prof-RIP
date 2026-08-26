const fs = require('fs');
const urls = [
"https://ibb.co/MxWM7DC4",
"https://ibb.co/QvSD63bL",
"https://ibb.co/vxybJ8z1",
"https://ibb.co/sv95bmXf",
"https://ibb.co/svYpsWzt",
"https://ibb.co/QjDp4PsW",
"https://ibb.co/s9FD5nWt",
"https://ibb.co/nNjbrHSG",
"https://ibb.co/jn0s5YQ",
"https://ibb.co/MxWM7DC4",
"https://ibb.co/p6P0K8xB",
"https://ibb.co/tMQNxBjq",
"https://ibb.co/Ldd9qdqC",
"https://ibb.co/HThBFF9W",
"https://ibb.co/LKzMrJy",
"https://ibb.co/qMR8Q6sq",
"https://ibb.co/HfF8pzxq",
"https://ibb.co/qYJPddMm",
"https://ibb.co/1fvm4hX8",
"https://ibb.co/PZ9rnmVn",
"https://ibb.co/fVLMnnfM",
"https://ibb.co/pvmFKJDJ",
"https://ibb.co/DDNSTmsD",
"https://ibb.co/rGf6pZzK",
"https://ibb.co/1tdt9SZK",
"https://ibb.co/k6v4sQjP",
"https://ibb.co/rG7qtFZw"
];

async function run() {
  const directUrls = [];
  for (const url of new Set(urls)) {
    try {
      const res = await fetch(url);
      const text = await res.text();
      const match = text.match(/<meta property="og:image" content="([^"]+)"/);
      if (match && match[1]) {
        directUrls.push(match[1]);
      } else {
        console.log("No match for", url);
      }
    } catch (e) {
      console.error("Error fetching", url, e);
    }
  }
  fs.writeFileSync('direct_urls.json', JSON.stringify(directUrls, null, 2));
  console.log("Done. Found", directUrls.length, "urls.");
}
run();
