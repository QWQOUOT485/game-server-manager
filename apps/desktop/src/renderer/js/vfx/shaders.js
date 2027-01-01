(() => {
  const V = window.GSM_APP.vfx;
  const header = `#version 300 es
    precision highp float;
    precision highp int;
  `;
  const common = `
    uniform vec2 size, gem;
    uniform vec4 frame;
    uniform float time, sweep, flow, pixelRatio, sidebar, titlebar, radius;
    uniform vec3 core, mid, deep, prism;
    const float tau = 6.2831853;
    float sat(float x) { return clamp(x, 0., 1.); }
    mat2 rot(float a) { return mat2(cos(a),sin(a),-sin(a),cos(a)); }
    vec2 polar(float a) { return vec2(cos(a),sin(a)); }
    vec4 project(vec2 p) { return vec4(p / size * vec2(2,-2) + vec2(-1,1), 0, 1); }
    vec4 random4(int index) {
      uvec4 x = uint(index) * uvec4(1597334677u,3812015801u,2798796415u,197830471u) + 131u;
      x = (x ^ (x >> 16u)) * 2246822519u;
      x = (x ^ (x >> 13u)) * 3266489917u;
      return vec4(x ^ (x >> 16u)) / 4294967296.;
    }
    vec3 spectrum(float t) { return mix(deep*deep, prism*prism, t); }
    float wave(float x, float s) { return (@waves) * sin(s * 3.14159); }
    vec2 front(float x, float s) {
      return frame.xy + frame.zw * vec2(x, 2.*s-x+wave(x,s));
    }
    float burst(float t) { return 1.-exp(-max(0.,t-.72)*8.); }
    vec2 center(float t) {
      return size*.5 + 3.4*vec2(sin(132.*t),cos(167.*t))*smoothstep(.53,.72,t)*(1.-step(.72,t));
    }
    vec2 spiral(float u, float arm, float t) {
      float a = arm*tau/10.+.23*sin(arm*21.)+.82*u-.96*t;
      return polar(a)*vec2(1.32,1.)*u*size.y*1.01*burst(t);
    }
  `;
  const screen = header + `
    out vec2 uv;
    void main() {
      uv = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
      gl_Position = vec4(uv*2.-1.,0,1);
    }
  `;
  const fragment = header + `
    in vec2 uv;
    out vec4 color;
  `;
  const scene = fragment + common + `
    float line(float x,float width) { return exp(-abs(x)/width); }
    float ring(vec2 p, float a, float r) {
      vec2 q = rot(a)*p*vec2(1.,3.35);
      return line(length(q)-r,.00175)*(.58+.42*sin(atan(q.y,q.x)*3.+time*5.));
    }
    vec3 architecture(vec2 p) {
      vec2 h = frame.zw*.5;
      vec2 q = abs(p-h)-h+radius;
      float d = abs(length(max(q,0.))+min(max(q.x,q.y),0.)-radius);
      float path = (p.x+p.y)/(frame.z+frame.w);
      if (all(greaterThan(p,vec2(0))) && all(lessThan(p,frame.zw))) {
        d = min(d,abs(p.y-titlebar));
        if (p.y>titlebar) d = min(d,abs(p.x-sidebar));
      }
      float age = (time-1.02)*2.55-path;
      float trace = smoothstep(-.04,.02,age)*(1.-smoothstep(.36,1.9,age));
      return (prism*prism*line(d,1.1)+mid*line(d,7.)*.24)*trace*(.65+line(age,.055)*4.);
    }
    vec3 dispersion(float d) {
      return vec3(line(d-3.,1.8),line(d,1.6),line(d+3.,2.))*0.65 + mid*line(d,10.)*.25;
    }
    void main() {
      vec2 p = vec2(uv.x,1.-uv.y)*size;
      vec2 v = (p-center(time))/size.y;
      float r = length(v), a = atan(v.y,v.x);
      vec3 c = vec3(0);
      if (time < .78 && time >= 0.) {
        float charge = smoothstep(.35,.72,time);
        float scale = .71+.29*smoothstep(.0,.36,time)+charge*.06;
        float orbit = ring(v,-.29+.1*sin(time*3.),.296*scale)
                    + ring(v,.53+.1*cos(time*4.),.254*scale);
        float beams = pow(max(0.,sin(9.*a+time*3.)),31.)+.72*pow(max(0.,cos(17.*a-4.*time)),84.);
        c = spectrum(.78)*orbit + mid*exp(-8.*r)*.68
          + mix(prism,core,.32)*beams*charge*charge*3.*exp(-5.4*r);
        c *= smoothstep(0.,.22,time)*(1.-smoothstep(.72,.78,time));
      }
      if (time>.705 && time<1.35) {
        float b = burst(time);
        float flash = smoothstep(.705,.736,time)*exp(-max(0.,time-.736)*17.);
        c += core*flash*(line(r,.105)*6.+line(v.y,.003)*line(v.x,.28)*4.);
        c += (dispersion((r-b*.71)*size.y)+dispersion((r-b*.56)*size.y)*.58)
            * (1.-smoothstep(.735,1.18,time));
        c += spectrum(.6)*exp(-r*7.)*(1.-smoothstep(.78,1.28,time));
      }
      if (time>1. && time<2.42) {
        vec2 fp = p-frame.xy;
        vec2 fh = frame.zw*.5;
        vec2 fq = abs(fp-fh)-fh+radius;
        float frameDist = length(max(fq,0.))+min(max(fq.x,fq.y),0.)-radius;
        float inFrame = 1.-smoothstep(-1.5,4.,frameDist);
        c += architecture(fp);
        float x = fp.x/frame.z;
        float d = p.y-front(x,sweep).y;
        float hot = .65+.35*sin(94.*x+time*19.+sin(184.*x-time*25.));
        float grid = pow(abs(cos(.23*p.y)*cos(.23*p.x)),10.);
        c += (core*line(d,2.2)*2.+spectrum(hot)*line(d,32.)*.53
          + prism*grid*line(d,102.)*.21*step(d,0.))*inFrame*smoothstep(1.16,1.28,time)*(1.-smoothstep(2.23,2.4,time));
      }
      if (flow>=0.) {
        vec2 q = p-gem;
        vec2 k = rot(.78)*q;
        float star = line(q.x,1.25)*line(q.y,23.) + line(q.y,1.2)*line(q.x,68.)
                   + (line(k.x,1.1)+line(k.y,1.1))*line(length(k),15.);
        float pulse = 1.-.78*smoothstep(.33,time<0. ? .79 : .98,flow);
        c += (prism*line(length(q),18.)+core*star*2.3)*smoothstep(0.,.08,flow)*pulse;
      }
      color = vec4(c,0);
    }
  `;

  const meshVS = header + common + `
    layout(location=0) in vec3 position;
    layout(location=1) in vec3 normal;
    uniform int kind;
    out vec3 local, n, bary;
    out float visibility, tint;
    void main() {
      vec4 seed = random4(gl_InstanceID+43);
      float b = burst(time), charge = smoothstep(.36,.72,time);
      float appear = smoothstep(0.,.31,time);
      float scale = size.y*.145*(.18+.82*appear);
      float yaw = time*1.63+.35, tilt = .24, roll = .17;
      vec2 origin = center(time);
      visibility = appear;
      local = position;
      tint = seed.x;
      vec3 p = position;
      if (kind==0) {
        p += normal*(.082*charge*charge+b*.95);
        visibility *= 1.-smoothstep(.72,.78,time);
      } else if (kind==1) {
        scale *= gl_InstanceID==0 ? .49 : .28;
        yaw *= -2.8;
        roll = time*4.;
        visibility *= 1.-smoothstep(.72,.765,time);
      } else {
        float angle = float(gl_InstanceID)*2.39996+seed.x*.4;
        vec2 offset = polar(angle+b*.18)*vec2(1.36,1.)*b*(.12+.87*seed.y);
        if (gl_InstanceID < 18) {
          float a = float(gl_InstanceID)*tau/18.+time*(seed.w+.45);
          vec2 orbit = rot(.32)*polar(a)*vec2(.305,.215);
          offset += orbit*(1.-b)*(.65+.35*appear);
        } else visibility *= smoothstep(.717,.735,time);
        float pull = smoothstep(.99,1.54,time);
        origin += rot(pull*1.5)*offset*size.y;
        origin = mix(origin,front(seed.x,sweep)+vec2(0,seed.y*100.),pull);
        scale = size.y*(.006+.023*pow(seed.z,3.))*(1.-pull*.85);
        visibility *= 1.-smoothstep(1.19,1.51,time);
        yaw = angle+time*seed.z*8.;
        tilt = seed.x*5.+time*2.;
        roll = angle+time*(1.+4.*seed.y);
      }
      n = normal;
      p.xz = rot(yaw)*p.xz; n.xz = rot(yaw)*n.xz;
      p.yz = rot(tilt)*p.yz; n.yz = rot(tilt)*n.yz;
      p.xy = rot(roll)*p.xy; n.xy = rot(roll)*n.xy;
      float perspective = 1./(1.-p.z*scale/size.y);
      gl_Position = project(origin+p.xy*scale*perspective);
      gl_Position.z = -p.z*scale/size.y;
      bary = vec3(0); bary[gl_VertexID%3] = 1.;
    }
  `;
  const meshFS = header + common + `
    uniform int kind;
    in vec3 local, n, bary;
    in float visibility, tint;
    out vec4 color;
    float cracks(vec2 p) {
      vec2 cell = floor(p);
      float first = 5., second = 5.;
      for(int i=-1;i<=1;i++) for(int j=-1;j<=1;j++) {
        vec2 g = vec2(i,j);
        vec2 h = fract(sin(mat2(127.1,311.7,269.5,183.3)*(cell+g))*4375.545);
        vec2 v = g+h-fract(p);
        float d = dot(v,v);
        second = min(second,max(first,d));
        first = min(first,d);
      }
      return 1.-smoothstep(.002,.038,second-first);
    }
    float env(vec3 v) {
      return .025+.4*pow(abs(v.y),4.)+.57*exp(-30.*abs(v.y+v.x*.4-.24));
    }
    void main() {
      if(visibility<.003) discard;
      vec3 edge = bary/max(fwidth(bary),vec3(.0001));
      float bevel = 1.-smoothstep(.04,.96,min(edge.x,min(edge.y,edge.z)));
      vec3 N = faceforward(normalize(n),vec3(0,0,-1),n);
      float rim = pow(1.-N.z,2.);
      vec3 view = normalize(vec3(local.xy*.34,-1));
      vec3 dispersion = vec3(env(refract(view,N,.61)),env(refract(view,N,.69)),env(refract(view,N,.78)));
      float sky = env(reflect(view,N));
      float light = max(0.,dot(N,normalize(vec3(-.46,-.62,.81))));
      vec3 c = spectrum(.21+.26*N.x)*(.045+light*light*.55)+dispersion*mid*.57;
      c += sky*prism*.57 + core*pow(light,28.) + rim*prism*.6;
      if(kind==0) {
        float heat = smoothstep(.35,.72,time);
        vec2 f = local.xy + local.z*vec2(.36,-.28);
        float split = cracks(f*2.7)+.44*cracks(f*5.3+2.9);
        float under = exp(-dot(local.xy,local.xy)*6.);
        c += split*heat*heat*(.55+under)*mix(prism,core,.53)*1.65;
        c += under*(.33+heat*.67)*spectrum(.65)*(.55+.45*sin(local.x*11.+time*9.+N.y*5.));
        // Facet-dependent glints from the rotating core under the smoked shell.
        float spin = atan(local.y,local.x) + time*4.;
        float caustic = pow(abs(cos(spin*3.+N.x*2.)),12.);
        c += under*caustic*prism*(.23+.57*heat);
        c += bevel*(.23+heat*.62)*prism;
      } else if(kind==1) c += mix(prism,core,tint)*1.25;
      else c += bevel*prism*.35+pow(abs(N.x),10.)*core*1.6;
      color = vec4(c*visibility,visibility);
    }
  `;

  const paths = `
    uniform vec4 targets[24]; // destination, delay, travel time
    uniform int count;
    vec2 river(vec2 end, float u, float lane) {
      float v = 1.-u;
      vec2 d = end-gem;
      vec2 a = gem+vec2(.08*d.x,max(22.,d.y*.53));
      vec2 b = end-vec2(.11*d.x,d.y*.54);
      vec2 curve = v*v*v*gem + 3.*v*u*(v*a+u*b) + u*u*u*end;
      vec2 normal = normalize(vec2(-d.y,d.x)+.001);
      return curve+normal*(lane*11.+sin(u*7.+lane*3.-flow*6.)*5.)*sin(u*3.14159);
    }
    float progress(vec4 target) { return (flow-target.z)/target.w; }
  `;
  const particles = common + paths + `
    out vec2 coord;
    out vec3 tint;
    flat out int style;

    vec2 flight(float t, vec4 h, float id) {
      float a = h.x*tau;
      float b = burst(t);
      float depth = .55+.65*h.z;
      float inflow = 1.-smoothstep(-.07,.47,t);
      vec2 orbit = polar(a+t*(.6+h.z)+inflow*2.)*vec2(1.35,1.)*(.08+.24*h.y+inflow*.47);
      vec2 p = polar(a+b*.24)*vec2(1.37,1.)*(.068+b*(.21+.75*h.y))*depth;
      if (h.w<.28) p = spiral(.12+.95*h.y,mod(id,10.),t)/size.y+polar(a)*(.08+.12*b)*h.z;
      vec3 q = vec3(orbit*10.,h.w*4.+t*1.8);
      vec2 curl = vec2(cos(q.y+q.z)-sin(q.z),sin(q.x-q.z)+cos(q.z));
      vec2 v = mix(orbit+curl*.025,p,smoothstep(.69,.738,t));
      float pull = smoothstep(1.0,1.39+h.z*.24,t);
      vec2 destination = front(h.x,sweep) + vec2(0,(h.y-.48)*(64.+140.*h.z));
      return mix(center(t)+rot(pull*1.45)*v*size.y,destination,pull);
    }
    void main() {
      #ifdef DUST
        int id = gl_VertexID+17015;
      #else
        int id = gl_InstanceID;
      #endif
      vec4 h = random4(id);
      vec2 p, velocity;
      float power = .0, width = 1.;
      style = 0;
      coord = vec2(0);
      vec3 c = spectrum(h.z);
      if (flow >= 0.) {
        vec4 target = targets[id % count];
        float age = progress(target);
        float u = age-h.x*(time<0. ? 1.18 : 1.74);
        float lane = (h.y-.5)*(1.+7.*pow(h.z,4.));
        p = river(target.xy,u,lane);
        velocity = p-river(target.xy,u-.034,lane);
        power = step(0.,u)*(1.-smoothstep(.86,1.04,u))*(.055+.36*pow(h.w,5.));
        width = .56+1.15*h.w;
        if (id<count*26) {
          float dt = (age-1.)*target.w;
          vec2 dir = polar(h.y*tau);
          float speed = 85.+210.*h.z;
          p = target.xy+dir*speed*dt+vec2(0,345.*dt*dt);
          velocity = dir*speed*.023;
          width = 1.55;
          power = step(0.,dt)*(1.-smoothstep(.02,.26,dt))*1.65;
          c = mix(core,prism,h.x);
        }
      } else {
        float pull = smoothstep(1.02,1.58,time);
        p = flight(time,h,float(id));
        velocity = p-flight(time-.008,h,float(id));
        // The sweep advances separately from the orbital motion.
        velocity.y += pull*frame.w*.013;
        float pulse = smoothstep(.715,.75,time)*(1.-smoothstep(.87,1.32,time));
        float gain = smoothstep(0.,.22,time)*(1.-smoothstep(1.97,2.10,time));
        float glint = pow(h.w,6.);
        width = .62+1.35*glint;
        power = gain*(.008+.175*glint)*(.28+1.55*pulse+.51*pull);
        if (h.w>.98) c = mix(mid,core,.61);
        #ifdef DUST
          float lens = .7+.3*sin(time*14.+h.y*32.);
          width = .85+2.1*h.z;
          power = gain*(.034+.27*glint)*lens;
          if (h.z>.997) {
            style=1;
            width = 10.+35.*h.x;
            power = gain*(.016+.033*h.y)*lens;
          } else if (h.z>.991) {
            style=2;
            width = 5.+14.*h.x;
            power = gain*(.38+glint)*lens;
          }
        #endif
      }
      if(power<.002) {
        gl_Position = vec4(2,2,0,1);
        gl_PointSize = 1.;
      } else {
        #ifdef DUST
          gl_Position = project(p);
          gl_PointSize = width*pixelRatio;
        #else
          vec2 along = normalize(velocity+vec2(.0001));
          float len = clamp(length(velocity)*(.36+1.26*h.w),1.32,69.);
          coord = vec2(float(gl_VertexID/2),float(gl_VertexID%2)*2.-1.);
          vec2 delta = along*len*(coord.x-.9)+vec2(-along.y,along.x)*coord.y*width;
          gl_Position = project(p+delta);
        #endif
      }
      tint = c*power;
    }
  `;
  const sparks = `
    in vec2 coord;
    in vec3 tint;
    flat in int style;
    out vec4 color;
    void main() {
      #ifdef DUST
        vec2 q = abs(gl_PointCoord*2.-1.);
        float r = length(q);
        float intensity = exp(-4.*r*r);
        if(style==1) intensity = (.79+.21*smoothstep(.54,.8,r))*(1.-smoothstep(.69,1.,r));
        if(style==2) intensity = exp(-min(q.x,q.y)*18.)*(1.-smoothstep(.0,1.,r)) + exp(-14.*r);
      #else
        float intensity = pow(clamp(coord.x,0.,1.),.82)*(1.-smoothstep(.81,1.,coord.x))*exp(-4.*coord.y*coord.y);
      #endif
      color = vec4(tint*intensity,0);
    }
  `;

  const ribbonVS = header + common + paths + `
    out vec2 coord;
    out vec3 tint;
    uniform int mode; // 0 spiral, 1 front, 2 stream, 3 impact
    vec2 path(float u,float index) {
      if(mode==0) return center(time)+spiral(u,mod(index,10.),time);
      if(mode==1) return front(u,sweep)+vec2(0,34.*sin(u*13.+time*7.+index*4.)+20.*sin(index*46.));
      vec4 target = targets[gl_InstanceID % count];
      if(mode==2) return river(target.xy,u,sin(index*41.));
      float age = (progress(target)-1.)*target.w;
      return target.xy+polar(u*tau)*vec2(1.,.51)*(3.+age*155.);
    }
    void main() {
      float index = float(gl_InstanceID);
      float u = float(gl_VertexID/2)/128.;
      float side = float(gl_VertexID%2)*2.-1.;
      vec4 h = random4(gl_InstanceID+177);
      float width, strength;
      if(mode==0) {
        width = (9.+h.z*21.)*sin(u*3.14159);
        strength = (1.-smoothstep(.81,1.21,time))*smoothstep(.72,.769,time)*(2.54-u*1.78);
        if(index>=10.) { width *= .21; strength *= .74; }
      } else if(mode==1) {
        width = 2.+h.z*7.;
        strength = smoothstep(1.16,1.37,time)*(1.-smoothstep(2.19,2.34,time))*.49;
      } else {
        vec4 target = targets[gl_InstanceID % count];
        float age = progress(target);
        if(mode==2) {
          float head = age-u;
          width = (3.+9.*h.z)*(.45+.85*sin(u*3.14159));
          strength = smoothstep(0.,.1,head)*(1.-smoothstep(.61,2.32,head))*1.15;
        } else {
          float dt = (age-1.)*target.w;
          strength = step(0.,dt)*(1.-smoothstep(.0,.26,dt))*1.58;
          width = 1.35;
        }
      }
      vec2 p = path(u,index);
      vec2 tangent = normalize(path(u+.003,index)-path(u-.003,index)+.00001);
      gl_Position = project(p+vec2(-tangent.y,tangent.x)*side*width);
      tint = mix(spectrum(h.w),core,.13)*strength;
      coord = vec2(u,side);
    }
  `;
  const ribbonFS = header + `
    in vec2 coord;
    in vec3 tint;
    uniform float time, flow;
    out vec4 color;
    void main() {
      float u = coord.x, y = coord.y;
      float phase = u*21.-max(time,flow)*13.;
      float strand = sin(phase+4.*y+sin(phase*1.7))*.36;
      float filaments = .5+.5*sin(y*27.+phase+strand*5.);
      float silk = exp(-abs(y-strand)*11.)+.11+.21*filaments;
      color = vec4(tint*(silk*(1.-abs(y))+.78*exp(-abs(y+.86)*21.)),0);
    }
  `;

  const downsample = fragment + `
    uniform sampler2D source;
    uniform int extractBright;
    void main() {
      vec2 d = .75/vec2(textureSize(source,0));
      vec3 c = texture(source,uv).rgb*4.;
      c += texture(source,uv+d).rgb + texture(source,uv-d).rgb;
      c += texture(source,uv+vec2(d.x,-d.y)).rgb + texture(source,uv+vec2(-d.x,d.y)).rgb;
      c = clamp(c*.125,0.,12.);
      if(extractBright==1) c *= smoothstep(.32,.90,max(c.r,max(c.g,c.b)));
      color = vec4(c,0);
    }
  `;
  const upsample = fragment + `
    uniform sampler2D source;
    void main() {
      vec2 d = .78/vec2(textureSize(source,0));
      vec3 c = texture(source,uv+d).rgb+texture(source,uv-d).rgb;
      c += texture(source,uv+vec2(d.x,-d.y)).rgb+texture(source,uv+vec2(-d.x,d.y)).rgb;
      c *= 2.;
      c += texture(source,uv+vec2(2.*d.x,0)).rgb+texture(source,uv-vec2(2.*d.x,0)).rgb;
      c += texture(source,uv+vec2(0,2.*d.y)).rgb+texture(source,uv-vec2(0,2.*d.y)).rgb;
      color = vec4(c*.061,0);
    }
  `;
  const composite = fragment + `
    uniform sampler2D source, bloom;
    uniform float fade, edge;
    uniform vec2 size;
    void main() {
      vec4 s = texture(source,uv);
      vec3 x = clamp(s.rgb + texture(bloom,uv).rgb*.32,0.,24.);
      vec3 mapped = clamp((x*(2.51*x+.03))/(x*(2.43*x+.59)+.14),0.,1.);
      float luma = max(mapped.r,max(mapped.g,mapped.b));
      float glowA = pow(luma,.96)*smoothstep(.03,.22,luma)*.96;
      float solid = smoothstep(.84,.95,s.a);
      vec2 px = min(uv,1.-uv)*size;
      vec2 borderMask = smoothstep(vec2(.75),vec2(edge),px);
      float opacity = fade*borderMask.x*borderMask.y;
      float outA = clamp(mix(glowA,s.a,solid)*opacity,0.,1.);
      color = vec4(min(mapped*opacity,vec3(outA)),outA);
    }
  `;
  V.shaders = () => {
    const wave = V.waves.map(([f,v,a]) => `sin(x*${f}.0+s*(${v.toFixed(2)}))*${a}`).join('+');
    const dust = header + '#define DUST\n';
    const programs = {
      field: [screen,scene], crystal: [meshVS,meshFS],
      streak: [header+particles,header+sparks], dust: [dust+particles,dust+sparks],
      ribbon: [ribbonVS,ribbonFS], down: [screen,downsample],
      up: [screen,upsample], final: [screen,composite],
    };
    for (const pair of Object.values(programs)) {
      pair[0] = pair[0].replace('@waves',wave);
      pair[1] = pair[1].replace('@waves',wave);
    }
    return programs;
  };
})();
