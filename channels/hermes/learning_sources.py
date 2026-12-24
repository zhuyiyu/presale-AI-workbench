"""Expand an operator-curated source list only on vetted public sites."""
from urllib.parse import urljoin,urlsplit,urldefrag
from datetime import date
from lxml import html
from learning import request

INDEXES={True:[('NASA','https://science.nasa.gov/solar-system/planets/','/'),('NASA','https://science.nasa.gov/moon/','/moon/')],False:[('Google','https://developers.google.com/machine-learning/crash-course','/machine-learning/crash-course/'),('Google','https://developers.google.com/machine-learning/clustering/overview','/machine-learning/clustering/')]}

def discover(day,outside,fetch=request):
    offset=date.fromisoformat(day).toordinal()
    result=[]
    for author,index,prefix in INDEXES[outside]:
        try:
            doc=html.fromstring(fetch(index))
            pool={}
            for node in doc.xpath('//a[@href]'):
                url=urldefrag(urljoin(index,node.get('href'))).url
                u=urlsplit(url)
                if u.scheme!='https' or u.netloc!=urlsplit(index).netloc or u.query or not u.path.startswith(prefix) or url==index:continue
                if outside and not ('/facts/' in u.path or u.path.startswith('/moon/') or '/moons/' in u.path):continue
                if any(s in u.path for s in ('/exercise','/quiz','/video','/images','/gallery','/check-your','/programming','/framing/check','/resources')):continue
                pool[url]=True
            urls=sorted(pool)
            if not urls:continue
            for j in range(min(2,len(urls))):
                u=urls[(offset+j)%len(urls)]
                item=html.fromstring(fetch(u));title=' '.join(''.join(item.xpath('//h1[1]//text()')).split())
                title=title.split(' Stay organized')[0].strip()
                if 5<=len(title)<=130 and 'Interactive' not in title:
                    result.append(dict(author=author,url=u,title=title,anchor=title,section=title,outside=outside))
                    break
        except (OSError,ValueError,html.etree.ParserError):continue
    return result
