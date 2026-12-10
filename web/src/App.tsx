import { useRoute, parseRoute } from './lib/router';
import { ToastHost } from './components/kit';
import TouchApp from './touch/TouchApp';
import StaffApp from './staff/StaffApp';
import PhoneCredential from './phone/PhoneCredential';

export default function App() {
  const route = useRoute();
  const { path } = parseRoute(route);

  // 手机取物凭据页：独立移动页面（不带触屏顶栏/站员框架），路由 #/m/:token 或 #/pickup/:token
  const phoneMatch = path.match(/^\/(?:m|pickup)\/([A-Za-z0-9_-]+)$/);
  if (phoneMatch) {
    return (
      <>
        <PhoneCredential key={phoneMatch[1]} token={decodeURIComponent(phoneMatch[1])} />
        <ToastHost />
      </>
    );
  }

  return (
    <>
      {path === '/staff' ? <StaffApp /> : <TouchApp routePath={path} />}
      <ToastHost />
    </>
  );
}
