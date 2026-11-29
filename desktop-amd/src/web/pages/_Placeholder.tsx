import { Card, Empty, Button } from '../components/ui.tsx';
import { Icon, type IconName } from '../components/icons.tsx';

/** 未实现页面的占位（供分模块开发使用） */
export function Placeholder({
  title,
  hint,
  icon = 'spark',
  actions,
}: {
  title: string;
  hint?: string;
  icon?: IconName;
  actions?: Array<{ label: string; onClick: () => void }>;
}) {
  return (
    <div className="page">
      <Card>
        <Empty
          icon={icon}
          title={title}
          description={hint ?? '该工作室正在接入中，代码位置见文件顶部注释。'}
          action={
            actions?.length ? (
              <div className="row">
                {actions.map((action) => (
                  <Button key={action.label} size="sm" icon="spark" onClick={action.onClick}>
                    {action.label}
                  </Button>
                ))}
              </div>
            ) : undefined
          }
        />
      </Card>
      <Card title={<><Icon name="book" size={14} /> 开发约定</>}>
        <ul className="tiny dim" style={{ margin: 0, paddingLeft: 18, lineHeight: 2 }}>
          <li>本页由单一 owner 维护，请不要在别的页面里改这里的实现。</li>
          <li>调用后端统一走 <code>lib/api.ts</code> 的 get/post/patch/del/uploadFiles。</li>
          <li>样式只使用 <code>styles/app.css</code> 里已有的类，新的通用样式需要登记在设计系统里。</li>
        </ul>
      </Card>
    </div>
  );
}
